(function () {
  'use strict';

  if (localStorage.getItem('evermarkTheme') === 'light') document.body.classList.add('light-mode');

  const $ = id => document.getElementById(id);
  const money = (amount, currency) => new Intl.NumberFormat('en-KE', {
    style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2
  }).format(Number(amount));
  const date = value => value ? new Date(value).toLocaleString() : '-';
  const shown = value => value === null || value === undefined || value === '' ? '-' : String(value);

  function sessionUsername() {
    let user;
    try {
      user = JSON.parse(localStorage.getItem('evermarkUser') || 'null');
    } catch (err) {
      throw new Error('Your saved session is invalid. Please sign in again.');
    }
    if (!user || !user.username) throw new Error('Please sign in to view this page.');
    return user.username;
  }

  async function request(url, options) {
    const response = await fetch(url, options);
    const result = await response.json();
    if (!response.ok || result.success === false) {
      throw new Error(result.error || `Request failed (${response.status})`);
    }
    return result;
  }

  function rows(container, values) {
    container.replaceChildren();
    for (const columns of values) {
      const tr = document.createElement('tr');
      for (const value of columns) {
        const td = document.createElement('td');
        td.textContent = shown(value);
        tr.appendChild(td);
      }
      container.appendChild(tr);
    }
  }

  function showError(element, error) {
    element.textContent = error.message;
    element.classList.add('error');
  }

  function ProfileWalletPage() {
    let user, settings, transactions = [];
    const status = $('page-status');
    const content = $('profile-content');

    function renderTransactions() {
      const type = $('tx-type').value;
      const statusFilter = $('tx-status').value;
      const filtered = transactions.filter(tx => (!type || tx.type === type) && (!statusFilter || tx.status === statusFilter));
      rows($('transactions'), filtered.map(tx => [tx.reference, tx.type, money(tx.amount, 'KES'), tx.status, tx.gateway_ref, date(tx.created_at)]));
      $('tx-empty').hidden = filtered.length !== 0;
    }

    async function load() {
      status.hidden = false;
      status.classList.remove('error');
      status.textContent = 'Loading account...';
      content.hidden = true;
      try {
        const username = sessionUsername();
        const data = await request(`/api/account-pages?page=profile&username=${encodeURIComponent(username)}`);
        const rate = Number(data.settings.usd_rate);
        const minDeposit = Number(data.settings.min_deposit);
        const minWithdrawal = Number(data.settings.min_withdrawal);
        if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(minDeposit) || minDeposit <= 0 || !Number.isFinite(minWithdrawal) || minWithdrawal <= 0) {
          throw new Error('Platform payment settings are invalid.');
        }
        user = data.user;
        settings = { rate, minDeposit, minWithdrawal };
        transactions = data.transactions;
        $('username').textContent = shown(user.username);
        $('email').textContent = shown(user.email);
        $('phone').textContent = shown(user.phone);
        $('created-at').textContent = date(user.created_at);
        $('real-balance').textContent = money(user.real_balance, 'KES');
        $('demo-balance').textContent = money(user.demo_balance, 'KES');
        $('real-usd').textContent = `Approximately ${money(Number(user.real_balance) / rate, 'USD')}`;
        $('demo-usd').textContent = `Approximately ${money(Number(user.demo_balance) / rate, 'USD')}`;
        $('exchange-rate').textContent = `Exchange rate: 1 USD = ${money(rate, 'KES')}`;
        $('deposit-min').textContent = `Minimum deposit: ${money(minDeposit, 'KES')}`;
        $('withdraw-min').textContent = `Minimum withdrawal: ${money(minWithdrawal, 'KES')}`;
        for (const id of ['deposit-form', 'withdraw-form']) {
          const form = $(id);
          form.elements.amount.min = Math.ceil(id === 'deposit-form' ? minDeposit : minWithdrawal);
          if (!form.elements.phone.value) form.elements.phone.value = user.phone || '';
        }
        renderTransactions();
        status.hidden = true;
        content.hidden = false;
      } catch (err) {
        showError(status, err);
      }
    }

    async function submit(event, type) {
      event.preventDefault();
      const form = event.currentTarget;
      const message = $(`${type}-status`);
      message.classList.remove('error');
      const amount = Number(form.elements.amount.value);
      let phone = form.elements.phone.value.replace(/\D/g, '');
      if (phone.startsWith('0')) phone = '254' + phone.slice(1);
      else if (phone.startsWith('7') || phone.startsWith('1')) phone = '254' + phone;
      const minimum = type === 'deposit' ? settings.minDeposit : settings.minWithdrawal;
      if (!Number.isSafeInteger(amount) || amount < minimum || amount <= 0) {
        return showError(message, new Error(`Enter a whole KES amount of at least ${money(minimum, 'KES')}.`));
      }
      if (!/^254[71]\d{8}$/.test(phone)) {
        return showError(message, new Error('Enter a valid M-Pesa phone number.'));
      }
      if (type === 'withdraw' && amount > Number(user.real_balance)) {
        return showError(message, new Error('Amount exceeds the real balance.'));
      }
      const button = form.querySelector('button');
      button.disabled = true;
      message.textContent = 'Submitting request...';
      try {
        const data = await request(type === 'deposit' ? '/api/stk-push' : '/api/withdraw', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: user.username, phone, amount })
        });
        message.textContent = type === 'deposit'
          ? `STK push requested. Reference: ${data.reference}. Refresh to check its status.`
          : `Withdrawal submitted. Reference: ${data.refNum}.`;
      } catch (err) {
        showError(message, err);
      } finally {
        button.disabled = false;
        await load();
      }
    }

    $('tx-type').addEventListener('change', renderTransactions);
    $('tx-status').addEventListener('change', renderTransactions);
    $('refresh-profile').addEventListener('click', load);
    $('deposit-form').addEventListener('submit', event => submit(event, 'deposit'));
    $('withdraw-form').addEventListener('submit', event => submit(event, 'withdraw'));
    load();
  }

  function TradeHistoryPage() {
    let trades = [], mode = 'real', requestId = 0;
    const status = $('page-status');
    const content = $('history-content');
    const tabs = Array.from(document.querySelectorAll('[data-mode]'));

    function renderTrades() {
      const type = $('trade-type').value;
      const statusFilter = $('trade-status').value;
      const filtered = trades.filter(trade => (!type || trade.trade_type === type) && (!statusFilter || trade.status === statusFilter));
      const settled = filtered.filter(trade => trade.status === 'settled');
      const wins = settled.filter(trade => trade.won === true).length;
      $('total-trades').textContent = filtered.length;
      $('win-rate').textContent = settled.length ? `${(wins / settled.length * 100).toFixed(1)}%` : '-';
      $('total-stake').textContent = money(filtered.reduce((sum, trade) => sum + Number(trade.stake), 0), 'KES');
      $('net-pnl').textContent = money(settled.reduce((sum, trade) => sum + Number(trade.payout) - Number(trade.stake), 0), 'KES');
      rows($('trades'), filtered.map(trade => [
        trade.trade_id, trade.trade_type, trade.status, money(trade.stake, 'KES'), trade.entry_rate,
        trade.exit_rate, money(trade.payout, 'KES'), trade.won === null ? '-' : trade.won ? 'Yes' : 'No', date(trade.settled_at)
      ]));
      $('trade-empty').hidden = filtered.length !== 0;
    }

    async function load() {
      const id = ++requestId;
      status.hidden = false;
      status.classList.remove('error');
      status.textContent = 'Loading trades...';
      content.hidden = true;
      try {
        const username = sessionUsername();
        const data = await request(`/api/account-pages?page=trades&mode=${encodeURIComponent(mode)}&username=${encodeURIComponent(username)}`);
        if (id !== requestId) return;
        tabs.find(tab => tab.dataset.mode === 'simulated').hidden = !data.sim_access;
        trades = data.trades;
        renderTrades();
        content.hidden = false;
        status.hidden = true;
      } catch (err) {
        if (id === requestId) showError(status, err);
      }
    }

    for (const tab of tabs) tab.addEventListener('click', () => {
      mode = tab.dataset.mode;
      for (const item of tabs) item.setAttribute('aria-selected', String(item === tab));
      load();
    });
    $('trade-type').addEventListener('change', renderTrades);
    $('trade-status').addEventListener('change', renderTrades);
    $('refresh-trades').addEventListener('click', load);
    load();
  }

  if ($('profile-content')) ProfileWalletPage();
  if ($('history-content')) TradeHistoryPage();
}());
