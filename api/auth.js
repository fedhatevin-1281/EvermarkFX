const crypto = require('crypto');
const { isConfigured, sbFetch } = require('../lib/supabase');

const MIN_PASSWORD_LEN = 6;
const MAX_PASSWORD_LEN = 128;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hashHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function validatePassword(password) {
  const raw = String(password || '');
  if (raw.length < MIN_PASSWORD_LEN) {
    return `Password must be at least ${MIN_PASSWORD_LEN} characters`;
  }
  if (raw.length > MAX_PASSWORD_LEN) {
    return `Password must be at most ${MAX_PASSWORD_LEN} characters`;
  }
  return null;
}

function safeUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    phone: user.phone,
    balance: Number(user.real_balance),
    real_balance: Number(user.real_balance),
    demo_balance: Number(user.demo_balance),
    sim_access: Boolean(user.sim_access)
  };
}

async function findUserByUsername(username) {
  const clean = String(username || '').trim();
  if (!clean) return null;
  const rows = await sbFetch(`users?username=ilike.${encodeURIComponent(clean)}&limit=1`);
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

module.exports = async function handler(req, res) {
  if (!isConfigured()) {
    return res.status(503).json({ success: false, error: 'Supabase not configured' });
  }

  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      const action = q.action || '';
      const username = String(q.username || '').trim();
      if (action !== 'me' || !username) {
        return res.status(400).json({ success: false, error: 'Use POST for sign in or registration' });
      }
      const user = await findUserByUsername(username);
      if (!user) {
        return res.status(404).json({ success: false, error: 'User not found' });
      }
      return res.status(200).json({ success: true, user: safeUser(user) });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method not allowed' });
    }

    const body = req.body || {};
    const action = String(body.action || 'login').toLowerCase();
    const username = String(body.username || '').trim();
    const password = String(body.password || '');

    if (!username) {
      return res.status(400).json({ success: false, error: 'Username is required' });
    }

    if (action === 'register') {
      if (username.length < 3 || username.length > 30 || !/^[a-zA-Z0-9_]+$/.test(username)) {
        return res.status(400).json({ success: false, error: 'Username must be 3-30 characters (letters, numbers, underscores)' });
      }
      const pwdErr = validatePassword(password);
      if (pwdErr) return res.status(400).json({ success: false, error: pwdErr });

      const phone = String(body.phone || '').trim();
      const phoneDigits = phone.replace(/\D/g, '');
      if (phoneDigits.length < 9) {
        return res.status(400).json({ success: false, error: 'Please enter a valid phone number' });
      }
      const email = String(body.email || '').trim().toLowerCase();

      const existing = await findUserByUsername(username);
      if (existing) {
        return res.status(409).json({ success: false, error: 'Username already exists. Please sign in instead.' });
      }
      if (email) {
        const byEmail = await sbFetch(`users?email=ilike.${encodeURIComponent(email)}&limit=1`);
        if (Array.isArray(byEmail) && byEmail.length > 0) {
          return res.status(409).json({ success: false, error: 'Email is already registered. Please sign in instead.' });
        }
      }

      const created = await sbFetch('users', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          username,
          phone,
          email: email || null,
          password_hash: hashPassword(password)
        }
      });
      const user = Array.isArray(created) ? created[0] : created;
      return res.status(201).json({ success: true, user: safeUser(user) });
    }

    if (action === 'set_password') {
      const user = await findUserByUsername(username);
      if (!user) {
        return res.status(404).json({ success: false, error: 'Account not found' });
      }
      if (user.password_hash) {
        return res.status(403).json({ success: false, error: 'This account already has a password. Please sign in with your password.' });
      }
      const pwdErr = validatePassword(password);
      if (pwdErr) return res.status(400).json({ success: false, error: pwdErr });
      if (body.confirmPassword !== undefined && String(body.confirmPassword) !== password) {
        return res.status(400).json({ success: false, error: 'Passwords do not match' });
      }

      const updated = await sbFetch(`users?id=eq.${encodeURIComponent(user.id)}`, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: {
          password_hash: hashPassword(password),
          updated_at: new Date().toISOString()
        }
      });
      const saved = Array.isArray(updated) && updated[0] ? updated[0] : user;
      return res.status(200).json({ success: true, user: safeUser(saved) });
    }

    if (action === 'login') {
      const user = await findUserByUsername(username);
      if (!user) {
        return res.status(401).json({ success: false, error: 'Invalid username or password' });
      }
      if (!user.password_hash) {
        return res.status(200).json({
          success: false,
          requiresPasswordSetup: true,
          username: user.username,
          error: 'Your existing account does not have a password yet. Create one to continue.'
        });
      }
      if (!password) {
        return res.status(400).json({ success: false, error: 'Please enter your password' });
      }
      if (!verifyPassword(password, user.password_hash)) {
        return res.status(401).json({ success: false, error: 'Invalid username or password' });
      }
      return res.status(200).json({ success: true, user: safeUser(user) });
    }

    return res.status(400).json({ success: false, error: 'Unknown auth action' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
};
