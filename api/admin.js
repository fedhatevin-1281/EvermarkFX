const { isConfigured, sbFetch, sbRpc } = require('../lib/supabase');

module.exports = async function handler(req, res) {
  if (!isConfigured()) {
    return res.status(200).json({ connected: false, error: 'Supabase not configured' });
  }

  try {
    if (req.method === 'GET') {
      const [users, ledger, audit, settingsRows, userOutcomes] = await Promise.all([
        sbFetch('users?order=created_at.desc&limit=500'),
        sbFetch('transactions?order=created_at.desc&limit=300'),
        sbFetch('admin_audit_log?order=created_at.desc&limit=200'),
        sbFetch('platform_settings?id=eq.1&limit=1'),
        sbFetch('user_outcomes?order=updated_at.desc&limit=500')
      ]);
      const cfg = (Array.isArray(settingsRows) && settingsRows[0]) || {};
      return res.status(200).json({
        connected: true,
        users: (users || []).map(u => ({
          id: u.id,
          username: u.username,
          email: u.email || '',
          phone: u.phone || '',
          realBalance: Number(u.real_balance || 0),
          demoBalance: Number(u.demo_balance || 0),
          simAccess: Boolean(u.sim_access)
        })),
        ledger: (ledger || []).map(t => ({
          id: t.id,
          ref: t.reference,
          username: t.username,
          type: t.type,
          amount: Number(t.amount || 0),
          status: t.status,
          note: t.note || '',
          phone: t.phone || '',
          createdAt: t.created_at
        })),
        audit: (audit || []).map(a => ({
          ts: a.created_at,
          action: a.action,
          username: a.target_username,
          change: a.amount_or_change,
          note: a.note || ''
        })),
        settings: {
          forceOutcome: cfg.force_outcome || 'auto',
          winRate: Number(cfg.win_rate ?? 45),
          forceWinRate: Number(cfg.force_win_rate ?? 85),
          forceLossRate: Number(cfg.force_loss_rate ?? 85),
          demoWinRate: Number(cfg.demo_win_rate ?? 100),
          simWinRate: Number(cfg.sim_win_rate ?? 70)
        },
        userOutcomes: (userOutcomes || []).map(o => ({
          identifier: o.identifier,
          rule: o.rule || 'auto',
          updatedAt: o.updated_at
        }))
      });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const { action } = body;

      if (action === 'verify_withdrawal') {
        const { txId, approve, reason, admin_email } = body;
        const rows = await sbFetch(`transactions?id=eq.${encodeURIComponent(txId)}&limit=1`);
        const tx = Array.isArray(rows) ? rows[0] : null;
        if (!tx) return res.status(404).json({ success: false, error: 'Withdrawal transaction not found' });
        if (tx.status !== 'pending_verification') return res.status(400).json({ success: false, error: `Cannot verify withdrawal with status: ${tx.status}. Expected: pending_verification.` });

        if (approve !== false) {
          // Admin approved - deduct balance (admin sends funds manually)
          // First verify user exists
          const userRows = await sbFetch(`users?username=ilike.${encodeURIComponent(tx.username)}&limit=1`);
          const user = Array.isArray(userRows) ? userRows[0] : null;
          if (!user) return res.status(404).json({ success: false, error: `User '${tx.username}' not found in database` });
          
          const userBalance = Number(user.real_balance || 0);
          const withdrawAmount = Number(tx.amount || 0);
          if (userBalance < withdrawAmount) {
            return res.status(400).json({ success: false, error: `Insufficient balance. User has KES ${userBalance.toFixed(2)}, withdrawal amount is KES ${withdrawAmount.toFixed(2)}` });
          }

          const newBalance = await sbRpc('adjust_user_balance', {
            p_username: tx.username,
            p_delta: -withdrawAmount,
            p_is_demo: false
          });

          if (newBalance === null || newBalance === undefined) {
            return res.status(500).json({ success: false, error: 'Failed to adjust user balance - RPC returned null' });
          }

          await sbFetch(`transactions?id=eq.${encodeURIComponent(txId)}`, {
            method: 'PATCH',
            body: {
              status: 'completed',
              verified_by: admin_email || 'admin',
              verified_at: new Date().toISOString(),
              note: `Approved by admin - manual M-Pesa sent`,
              updated_at: new Date().toISOString()
            }
          });
          await sbFetch('admin_audit_log', {
            method: 'POST',
            body: {
              action: 'Withdrawal Approved & Completed',
              target_username: tx.username,
              amount_or_change: `-KES ${Number(tx.amount).toFixed(2)}`,
              note: `${tx.reference} → ${tx.phone} (manual M-Pesa)`
            }
          });
          return res.status(200).json({ success: true, newBalance: Number(newBalance), message: 'Withdrawal approved and balance deducted' });
        } else {
          // Admin rejected - withdrawal cancelled, balance stays intact
          await sbFetch(`transactions?id=eq.${encodeURIComponent(txId)}`, {
            method: 'PATCH',
            body: {
              status: 'failed',
              verified_by: admin_email || 'admin',
              verified_at: new Date().toISOString(),
              note: `Rejected by admin - Reason: ${reason || 'No reason provided'}`,
              updated_at: new Date().toISOString()
            }
          });
          await sbFetch('admin_audit_log', {
            method: 'POST',
            body: {
              action: 'Withdrawal Rejected',
              target_username: tx.username,
              amount_or_change: `KES ${Number(tx.amount).toFixed(2)} (rejected)`,
              note: `${tx.reference} → ${reason || 'No reason'}`
            }
          });
          return res.status(200).json({ success: true, message: 'Withdrawal rejected' });
        }
      }

      if (action === 'manual_adjust') {
        const { username, type, amount, reason, ref, note } = body;
        const amt = Number(amount || 0);
        if (!username || amt <= 0) return res.status(400).json({ success: false, error: 'Invalid user or amount' });
        const delta = type === 'debit' ? -amt : amt;
        const newBal = await sbRpc('adjust_user_balance', { p_username: username, p_delta: delta, p_is_demo: false });
        const reference = ref || ('ADM-' + Date.now().toString().slice(-6));
        const status = type === 'debit' ? 'manual_debit' : 'manual_credit';

        await sbFetch('transactions', {
          method: 'POST',
          body: {
            reference,
            username,
            type: status,
            amount: amt,
            status,
            gateway: 'admin',
            note: note ? `${reason}: ${note}` : reason
          }
        });
        await sbFetch('admin_audit_log', {
          method: 'POST',
          body: {
            action: type === 'debit' ? 'Manual Debit' : 'Manual Credit',
            target_username: username,
            amount_or_change: `${type === 'debit' ? '-' : '+'}KES ${amt.toFixed(2)}`,
            note: `${reason} (${reference})`
          }
        });
        return res.status(200).json({ success: true, newBalance: Number(newBal) });
      }

      if (action === 'credit_failed') {
        const { txId } = body;
        const rows = await sbFetch(`transactions?id=eq.${encodeURIComponent(txId)}&limit=1`);
        const tx = Array.isArray(rows) ? rows[0] : null;
        if (!tx || tx.status !== 'failed') return res.status(404).json({ success: false, error: 'Failed transaction not found' });

        const newBal = await sbRpc('adjust_user_balance', { p_username: tx.username, p_delta: Number(tx.amount), p_is_demo: false });
        await sbFetch(`transactions?id=eq.${encodeURIComponent(txId)}`, {
          method: 'PATCH',
          body: {
            status: 'manual_credit',
            note: `${tx.note || ''} → Credited manually by admin`,
            updated_at: new Date().toISOString()
          }
        });
        await sbFetch('admin_audit_log', {
          method: 'POST',
          body: {
            action: 'Manual Gateway Recovery',
            target_username: tx.username,
            amount_or_change: `+KES ${Number(tx.amount).toFixed(2)}`,
            note: `Ref: ${tx.reference}`
          }
        });
        return res.status(200).json({ success: true, newBalance: Number(newBal) });
      }

      if (action === 'toggle_sim_access') {
        const { username, simAccess } = body;
        await sbFetch(`users?username=ilike.${encodeURIComponent(username)}`, {
          method: 'PATCH',
          body: { sim_access: Boolean(simAccess), updated_at: new Date().toISOString() }
        });
        await sbFetch('admin_audit_log', {
          method: 'POST',
          body: {
            action: '/simuted Access',
            target_username: username,
            amount_or_change: simAccess ? 'Granted' : 'Revoked',
            note: '70% win-rate simulation engine'
          }
        });
        return res.status(200).json({ success: true });
      }

      if (action === 'update_outcome_settings') {
        const allowed = ['auto', 'force_win', 'force_loss'];
        const forceOutcome = String(body.forceOutcome || 'auto');
        if (!allowed.includes(forceOutcome)) {
          return res.status(400).json({ success: false, error: 'Invalid forceOutcome mode' });
        }
        const clampPct = (val, fallback) => {
          if (val === undefined || val === null || val === '') return fallback;
          const n = Number(val);
          if (!Number.isFinite(n) || n < 0 || n > 100) {
            throw new Error('Rates must be numbers between 0 and 100');
          }
          return Math.round(n * 100) / 100;
        };

        const patch = {
          force_outcome: forceOutcome,
          win_rate: clampPct(body.winRate, 45),
          force_win_rate: clampPct(body.forceWinRate, 85),
          force_loss_rate: clampPct(body.forceLossRate, 85),
          demo_win_rate: clampPct(body.demoWinRate, 100),
          updated_at: new Date().toISOString()
        };

        await sbFetch('platform_settings?id=eq.1', { method: 'PATCH', body: patch });
        await sbFetch('admin_audit_log', {
          method: 'POST',
          body: {
            action: 'Outcome Controls Updated',
            target_username: 'GLOBAL',
            amount_or_change: forceOutcome,
            note: `Auto ${patch.win_rate}% | ForceWin ${patch.force_win_rate}% | ForceLoss ${patch.force_loss_rate}% (${Math.max(0, 100 - patch.force_loss_rate)}% win) | Demo ${patch.demo_win_rate}%`
          }
        });
        return res.status(200).json({
          success: true,
          settings: {
            forceOutcome: patch.force_outcome,
            winRate: patch.win_rate,
            forceWinRate: patch.force_win_rate,
            forceLossRate: patch.force_loss_rate,
            demoWinRate: patch.demo_win_rate
          }
        });
      }

      if (action === 'set_user_outcome') {
        const identifier = String(body.identifier || '').trim();
        if (!identifier) {
          return res.status(400).json({ success: false, error: 'Target identifier (username, phone, email, or id) is required' });
        }

        let mode = String(body.mode || '').trim();
        let rate = body.rate;
        if (!mode && body.rule) {
          const parts = String(body.rule).trim().split(':');
          mode = parts[0];
          if (parts[1] !== undefined) rate = parts[1];
        }
        if (!['auto', 'force_win', 'force_loss'].includes(mode)) {
          return res.status(400).json({ success: false, error: 'Outcome mode must be auto, force_win, or force_loss' });
        }

        let rule = mode;
        if (mode !== 'auto' && rate !== undefined && rate !== null && String(rate).trim() !== '') {
          const numRate = Number(rate);
          if (!Number.isFinite(numRate) || numRate < 0 || numRate > 100) {
            return res.status(400).json({ success: false, error: 'Custom rate must be between 0 and 100' });
          }
          rule = `${mode}:${Math.round(numRate * 100) / 100}`;
        }

        await sbFetch(`user_outcomes?identifier=ilike.${encodeURIComponent(identifier)}`, {
          method: 'DELETE'
        });

        if (rule !== 'auto') {
          await sbFetch('user_outcomes', {
            method: 'POST',
            body: {
              identifier,
              rule,
              updated_at: new Date().toISOString()
            }
          });
        }

        await sbFetch('admin_audit_log', {
          method: 'POST',
          body: {
            action: 'User Outcome Override',
            target_username: identifier,
            amount_or_change: rule,
            note: rule === 'auto' ? 'Cleared override (uses global setting)' : `Custom real-account rule: ${rule}`
          }
        });
        return res.status(200).json({ success: true, identifier, rule });
      }

      if (action === 'add_user') {
        const { username, phone, email } = body;
        if (!username) return res.status(400).json({ success: false, error: 'username required' });
        await sbFetch('users', {
          method: 'POST',
          body: { username: username.trim(), phone: phone || null, email: email || null }
        });
        await sbFetch('admin_audit_log', {
          method: 'POST',
          body: {
            action: 'Trader Added',
            target_username: username.trim(),
            amount_or_change: 'KES 0.00',
            note: 'Created in admin portal'
          }
        });
        return res.status(200).json({ success: true });
      }

      return res.status(400).json({ success: false, error: 'Unknown admin action' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};
