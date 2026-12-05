const express = require('express');
const router = express.Router();
const db = require('../db');

const VALID_TYPES = new Set(['receive', 'pay', 'note']);

function getTodayDateStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function computeStatus(entryType, totalAmount, settledAmount, explicitStatus) {
  if (entryType === 'note') {
    return explicitStatus === 'settled' ? 'settled' : 'pending';
  }
  if (explicitStatus === 'settled') return 'settled';
  if (totalAmount > 0 && settledAmount >= totalAmount) return 'settled';
  if (settledAmount > 0 && settledAmount < totalAmount) return 'partial';
  return 'pending';
}

function enrichRow(row, todayStr) {
  const total = Number(row.total_amount) || 0;
  const settled = Number(row.settled_amount) || 0;
  const remaining = row.status === 'settled' ? 0 : Math.max(0, total - settled);
  const dueDate = (row.due_date || '').trim();
  const isSettled = row.status === 'settled';
  const isOverdue = !isSettled && Boolean(dueDate) && dueDate < todayStr;
  const isDueToday = !isSettled && Boolean(dueDate) && dueDate === todayStr;

  return {
    ...row,
    total_amount: total,
    settled_amount: settled,
    remaining_amount: remaining,
    is_overdue: isOverdue,
    is_due_today: isDueToday
  };
}

function buildSummary(rows, todayStr) {
  let totalToReceive = 0;
  let totalToPay = 0;
  let dueTodayOrOverdueCount = 0;
  let pendingCount = 0;
  let settledCount = 0;

  for (const r of rows) {
    const remaining = r.status === 'settled' ? 0 : Math.max(0, (Number(r.total_amount) || 0) - (Number(r.settled_amount) || 0));
    if (r.status === 'settled') {
      settledCount++;
    } else {
      pendingCount++;
      if (r.entry_type === 'receive') totalToReceive += remaining;
      if (r.entry_type === 'pay') totalToPay += remaining;
      if (r.due_date && r.due_date <= todayStr) {
        dueTodayOrOverdueCount++;
      }
    }
  }

  return {
    totalToReceive,
    totalToPay,
    netBalance: totalToReceive - totalToPay,
    dueTodayOrOverdueCount,
    pendingCount,
    settledCount,
    totalCount: rows.length
  };
}

// List all ledger notes & summary
router.get('/', (req, res) => {
  try {
    const todayStr = getTodayDateStr();
    const allRows = db.query(`
      SELECT * FROM ledger_notes
      ORDER BY
        CASE WHEN status = 'settled' THEN 1 ELSE 0 END ASC,
        CASE WHEN due_date IS NULL OR due_date = '' THEN 1 ELSE 0 END ASC,
        due_date ASC,
        entry_date DESC,
        id DESC
    `);

    const summary = buildSummary(allRows, todayStr);
    const enriched = allRows.map(r => enrichRow(r, todayStr));

    res.json({
      success: true,
      today: todayStr,
      summary,
      data: enriched
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Create a new ledger note / baqaya hisab entry
router.post('/', (req, res) => {
  try {
    const body = req.body || {};
    const entryType = VALID_TYPES.has(body.entry_type) ? body.entry_type : 'receive';
    const partyName = (body.party_name || '').toString().trim();

    if (!partyName) {
      return res.status(400).json({ success: false, message: 'Person / Party name is required' });
    }

    const totalAmount = Math.max(0, parseFloat(body.total_amount) || 0);
    let settledAmount = Math.max(0, parseFloat(body.settled_amount) || 0);
    if (entryType !== 'note' && totalAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Please enter a valid amount greater than 0' });
    }
    if (totalAmount > 0 && settledAmount > totalAmount) {
      settledAmount = totalAmount;
    }

    const entryDate = (body.entry_date || getTodayDateStr()).toString().trim();
    const dueDate = (body.due_date || '').toString().trim();
    const phone = (body.phone || '').toString().trim();
    const category = (body.category || 'Cash Credit').toString().trim();
    const paymentMethod = (body.payment_method || 'Cash').toString().trim();
    const notes = (body.notes || '').toString().trim();
    const status = computeStatus(entryType, totalAmount, settledAmount, body.status);

    const result = db.run(`
      INSERT INTO ledger_notes (
        entry_type, party_name, phone, category,
        total_amount, settled_amount, entry_date, due_date,
        payment_method, status, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      entryType, partyName, phone, category,
      totalAmount, settledAmount, entryDate, dueDate,
      paymentMethod, status, notes
    ]);

    const created = db.queryOne('SELECT * FROM ledger_notes WHERE id = ?', [result.lastInsertRowid]);
    res.json({
      success: true,
      message: 'Entry saved to Ledger Notepad!',
      data: enrichRow(created, getTodayDateStr())
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update an existing ledger note
router.put('/:id', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.queryOne('SELECT * FROM ledger_notes WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Entry not found' });
    }

    const body = req.body || {};
    const entryType = VALID_TYPES.has(body.entry_type) ? body.entry_type : existing.entry_type;
    const partyName = (body.party_name !== undefined ? body.party_name : existing.party_name).toString().trim();
    if (!partyName) {
      return res.status(400).json({ success: false, message: 'Person / Party name is required' });
    }

    const totalAmount = body.total_amount !== undefined ? Math.max(0, parseFloat(body.total_amount) || 0) : existing.total_amount;
    let settledAmount = body.settled_amount !== undefined ? Math.max(0, parseFloat(body.settled_amount) || 0) : existing.settled_amount;
    if (entryType !== 'note' && totalAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Please enter a valid amount greater than 0' });
    }
    if (totalAmount > 0 && settledAmount > totalAmount) {
      settledAmount = totalAmount;
    }

    const entryDate = (body.entry_date !== undefined ? body.entry_date : existing.entry_date || '').toString().trim();
    const dueDate = (body.due_date !== undefined ? body.due_date : existing.due_date || '').toString().trim();
    const phone = (body.phone !== undefined ? body.phone : existing.phone || '').toString().trim();
    const category = (body.category !== undefined ? body.category : existing.category || 'Cash Credit').toString().trim();
    const paymentMethod = (body.payment_method !== undefined ? body.payment_method : existing.payment_method || 'Cash').toString().trim();
    const notes = (body.notes !== undefined ? body.notes : existing.notes || '').toString().trim();
    const status = computeStatus(entryType, totalAmount, settledAmount, body.status);

    db.run(`
      UPDATE ledger_notes SET
        entry_type = ?, party_name = ?, phone = ?, category = ?,
        total_amount = ?, settled_amount = ?, entry_date = ?, due_date = ?,
        payment_method = ?, status = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [
      entryType, partyName, phone, category,
      totalAmount, settledAmount, entryDate, dueDate,
      paymentMethod, status, notes, id
    ]);

    const updated = db.queryOne('SELECT * FROM ledger_notes WHERE id = ?', [id]);
    res.json({
      success: true,
      message: 'Entry updated successfully!',
      data: enrichRow(updated, getTodayDateStr())
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Record partial or full settlement (Wasooli / Adaigi)
router.post('/:id/settle', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = db.queryOne('SELECT * FROM ledger_notes WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Entry not found' });
    }

    const body = req.body || {};
    const todayStr = getTodayDateStr();
    const total = Number(existing.total_amount) || 0;
    const prevSettled = Number(existing.settled_amount) || 0;
    const remaining = Math.max(0, total - prevSettled);

    let newSettled = prevSettled;
    let newStatus = existing.status;

    if (existing.entry_type === 'note') {
      newStatus = body.reopen ? 'pending' : 'settled';
    } else if (body.reopen) {
      newSettled = 0;
      newStatus = 'pending';
    } else if (body.markFull) {
      newSettled = total;
      newStatus = 'settled';
    } else {
      const addAmount = Math.max(0, parseFloat(body.amount) || 0);
      if (addAmount <= 0) {
        return res.status(400).json({ success: false, message: 'Please enter a valid payment amount' });
      }
      newSettled = Math.min(total, prevSettled + addAmount);
      newStatus = newSettled >= total ? 'settled' : 'partial';
    }

    let updatedNotes = (existing.notes || '').trim();
    const actionDate = (body.payment_date || todayStr).trim();
    const method = (body.payment_method || existing.payment_method || 'Cash').trim();
    const extraNote = (body.note_append || '').trim();

    if (existing.entry_type !== 'note' && !body.reopen) {
      const paidNow = body.markFull ? remaining : Math.min(remaining, parseFloat(body.amount) || 0);
      if (paidNow > 0) {
        const actionWord = existing.entry_type === 'receive' ? 'Received' : 'Paid';
        const logLine = `[${actionDate}] ${actionWord} Rs. ${paidNow.toLocaleString()} (${method})${extraNote ? ' - ' + extraNote : ''}`;
        updatedNotes = updatedNotes ? `${updatedNotes}\n${logLine}` : logLine;
      }
    }

    db.run(`
      UPDATE ledger_notes SET
        settled_amount = ?, status = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [newSettled, newStatus, updatedNotes, id]);

    const updated = db.queryOne('SELECT * FROM ledger_notes WHERE id = ?', [id]);
    res.json({
      success: true,
      message: newStatus === 'settled' ? 'Marked as Settled / Clear!' : 'Partial payment recorded!',
      data: enrichRow(updated, todayStr)
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Delete an entry
router.delete('/:id', (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    db.run('DELETE FROM ledger_notes WHERE id = ?', [id]);
    res.json({ success: true, message: 'Entry deleted successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
