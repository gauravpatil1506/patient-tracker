/**
 * Ledger & Financial Operations
 * Handles pending balances, collected revenue, WhatsApp reminders, and delete management
 * Site-wide multi-row stacked alignment architecture
 */

window.PhysioLedger = (function() {
  let currentView = 'pending'; // 'pending' | 'received'
  let currentFilter = '';
  let olderLoadedCount = 0;
  let recentExtraCount = 0;
  let recentSearchQuery = '';
  let deleteMode = false;
  let cachedPendingListForWA = [];

  // Formats time into formatted string: e.g. "02 PM", "11 AM", "09 AM", "02:30 PM"
  function formatCompactTime(timeStr) {
    if (!timeStr || typeof timeStr !== 'string') return '';
    const parts = timeStr.trim().split(':');
    if (parts.length < 2) return '';
    let h = parseInt(parts[0], 10);
    let m = parseInt(parts[1], 10);
    if (isNaN(h) || isNaN(m)) return '';
    const ampm = h >= 12 ? 'PM' : 'AM';
    let h12 = h % 12;
    if (h12 === 0) h12 = 12;
    const hPad = String(h12).padStart(2, '0');
    const mStr = m === 0 ? '' : `:${String(m).padStart(2, '0')}`;
    return `${hPad}${mStr} ${ampm}`;
  }

  function switchLedgerView(view) {
    currentView = view;
    const btnPending = document.getElementById('btnTogglePending');
    const btnReceived = document.getElementById('btnToggleReceived');
    const pendingList = document.getElementById('pendingList');
    const receivedList = document.getElementById('receivedList');

    if (view === 'pending') {
      btnPending.classList.add('active-pending');
      btnReceived.classList.remove('active-received');
      pendingList.style.display = 'block';
      receivedList.style.display = 'none';
    } else {
      btnReceived.classList.add('active-received');
      btnPending.classList.remove('active-pending');
      pendingList.style.display = 'none';
      receivedList.style.display = 'block';
    }

    renderLedger();
  }

  function renderLedger() {
    const visits = PhysioDB.getVisits();
    const filterName = document.getElementById('ledgerPatientSelect').value;
    const summaryBadge = document.getElementById('ledgerSummary');
    const waButton = document.getElementById('waReminderBtn');
    const groupedBar = document.getElementById('groupedActionBar');
    const groupedQrBtn = document.getElementById('groupedQrBtn');

    if (filterName !== currentFilter) {
      currentFilter = filterName;
      olderLoadedCount = 0;
    }

    let pendingHTML = '';
    let foundPending = false;
    let pendingCount = 0;
    let pendingTotal = 0;
    let receivedRecords = [];
    cachedPendingListForWA = [];

    visits.forEach(v => {
      const d = v.date ? new Date(v.date) : null;
      if (!d || isNaN(d)) return;

      const displayDate = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
      const waDateStr = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-');
      const pType = (v.paymentType || '').toLowerCase().trim();
      const amountPaid = parseFloat(v.amountPaid) || 0;
      const totalFee = parseFloat(v.totalFee) || 0;

      if (filterName && v.name !== filterName) return;

      // Pending condition: unpaid or partially paid
      if (pType === 'pending' || ((pType === 'cash' || pType === 'online') && amountPaid < totalFee)) {
        foundPending = true;
        const balance = totalFee - amountPaid;
        pendingCount++;
        pendingTotal += balance;
        cachedPendingListForWA.push({ date: waDateStr, amount: balance });

        pendingHTML += `
        <div class="card ledger-due-card">
          <!-- Row 1: Patient Name & Outstanding Amount -->
          <div class="card-row-head">
            <h4 class="card-item-title">${v.name}</h4>
            <div class="due-badge-amount">₹${balance.toLocaleString('en-IN')}</div>
          </div>

          <!-- Row 2: Therapy / Session Type on its own dedicated full-width line -->
          <div class="card-row-therapy">
            <span class="therapy-pill">🩺 ${v.sessionType || 'Physiotherapy'}</span>
          </div>

          <!-- Row 3: Meta details with clean | separators -->
          <div class="card-row-meta">
            <span class="meta-item">📅 ${displayDate}</span>
            <span class="meta-sep">|</span>
            <span class="meta-item">📍 ${v.location || 'Clinic'}</span>
            <span class="meta-sep">|</span>
            <span class="meta-item">Fee: ₹${totalFee.toLocaleString('en-IN')}</span>
          </div>

          <!-- Row 4: 1-Tap Action Buttons -->
          <div class="card-row-actions">
            <button class="btn-micro-action btn-action-wa" onclick="PhysioPayments.sendSingleSessionWhatsAppInvoice('${v.name.replace(/'/g, "\\'")}', '${waDateStr}', ${balance}, '${(v.sessionType || 'Session').replace(/'/g, "\\'")}')" title="Send WhatsApp Invoice Link">
              ${PhysioPayments.getWhatsAppIconSVG(16)} <span>WhatsApp</span>
            </button>
            <button class="btn-micro-action btn-action-qr" onclick="PhysioPayments.showQRModal('${v.name.replace(/'/g, "\\'")}', 'Session: ${displayDate}', ${balance}, 'PhysioClinic')" title="Show UPI QR Code">
              📷 <span>QR</span>
            </button>
            <button class="btn-micro-action btn-action-cash" onclick="PhysioLedger.settlePayment(${v.id}, 'Cash', ${totalFee})" title="Mark Received via Cash">
              💵 <span>Cash</span>
            </button>
            <button class="btn-micro-action btn-action-online" onclick="PhysioLedger.settlePayment(${v.id}, 'Online', ${totalFee})" title="Mark Received via Online UPI">
              📱 <span>Online</span>
            </button>
          </div>
        </div>`;
      }

      if (amountPaid > 0) {
        receivedRecords.push({
          id: v.id,
          name: v.name,
          dateObj: d,
          displayDate: displayDate,
          amount: amountPaid,
          fee: totalFee,
          sessionType: v.sessionType || 'Session',
          location: v.location || 'Clinic',
          method: v.paymentType || 'Paid'
        });
      }
    });

    const pendingListEl = document.getElementById('pendingList');
    if (!foundPending) {
      pendingListEl.innerHTML = `
      <div class="card" style="text-align: center; padding: 28px 16px;">
        <div style="font-size: 2rem; margin-bottom: 8px;">✨</div>
        <p style="color: var(--text-muted); font-size: 14px; margin: 0;">Zero pending dues found ${filterName ? 'for ' + filterName : ''}!</p>
      </div>`;
      summaryBadge.style.display = 'none';
      if (waButton) waButton.style.display = 'none';
      groupedBar.style.display = 'none';
    } else {
      pendingListEl.innerHTML = pendingHTML;
      summaryBadge.innerText = `${pendingCount} Due: ₹${pendingTotal.toLocaleString('en-IN')}`;
      summaryBadge.style.display = 'block';

      if (filterName) {
        if (waButton) {
          waButton.style.display = 'flex';
          waButton.title = `Send Combined WhatsApp Invoice to ${filterName}`;
        }
        groupedBar.style.display = 'block';
        groupedQrBtn.innerText = `📷 Show Combined UPI QR (₹${pendingTotal.toLocaleString('en-IN')})`;
        groupedQrBtn.onclick = () => {
          PhysioPayments.showQRModal(filterName, `${pendingCount} Outstanding Sessions`, pendingTotal, 'PhysioClinic');
        };
      } else {
        if (waButton) waButton.style.display = 'none';
        groupedBar.style.display = 'none';
      }
    }

    // Render Received Records (Stacked row architecture with | separators)
    receivedRecords.sort((a, b) => b.dateObj.getTime() - a.dateObj.getTime());
    const initialLimit = 15;
    const currentLimit = initialLimit + olderLoadedCount;
    const visibleReceived = receivedRecords.slice(0, currentLimit);

    let receivedHTML = '';
    if (visibleReceived.length === 0) {
      receivedHTML = '<div class="card" style="text-align:center; padding: 24px;"><p style="color:var(--text-muted); margin:0;">No payment history recorded.</p></div>';
    } else {
      visibleReceived.forEach(rec => {
        receivedHTML += `
        <div class="card ledger-received-card">
          <!-- Row 1: Patient Name & Amount Received -->
          <div class="card-row-head">
            <h4 class="card-item-title">${rec.name}</h4>
            <div class="received-badge-amount">+₹${rec.amount.toLocaleString('en-IN')}</div>
          </div>

          <!-- Row 2: Therapy Type -->
          <div class="card-row-therapy">
            <span class="therapy-pill">🩺 ${rec.sessionType}</span>
          </div>

          <!-- Row 3: Meta details with | separators -->
          <div class="card-row-meta">
            <span class="meta-item">📅 ${rec.displayDate}</span>
            <span class="meta-sep">|</span>
            <span class="meta-item">Mode: <strong style="color:var(--text-main);">${rec.method}</strong></span>
            <span class="meta-sep">|</span>
            <span class="meta-item">📍 ${rec.location}</span>
          </div>
        </div>`;
      });

      if (receivedRecords.length > currentLimit) {
        receivedHTML += `
        <div style="text-align: center; margin: 16px 0;">
          <button class="btn-main btn-secondary" style="width: auto; padding: 10px 22px; font-size: 13px;" onclick="PhysioLedger.loadMoreReceived()">
            Load Older Payments
          </button>
        </div>`;
      }
    }

    document.getElementById('receivedList').innerHTML = receivedHTML;
  }

  function loadMoreReceived() {
    olderLoadedCount += 15;
    renderLedger();
  }

  // 1-Tap Settle Payment from Tab 3
  async function settlePayment(visitId, paymentMethod, fullAmount) {
    const ok = await PhysioApp.showConfirm(
      `Mark this session as PAID in full (₹${Number(fullAmount).toLocaleString('en-IN')}) via ${paymentMethod}?`,
      'Settle Session Payment',
      { confirmText: `Mark Paid (${paymentMethod})` }
    );
    if (!ok) return;

    try {
      await PhysioDB.updatePayment(visitId, paymentMethod, fullAmount);
      PhysioApp.showToast(`✓ Marked as Paid via ${paymentMethod}`, "success");
      renderLedger();
    } catch (e) {
      PhysioApp.showToast("Error updating payment", "error");
    }
  }

  // Dispatch WhatsApp Invoice (Header button for filtered patient)
  function dispatchWhatsAppReminder() {
    const filterName = document.getElementById('ledgerPatientSelect').value;
    if (!filterName) {
      PhysioApp.showToast("Please filter by a patient first", "info");
      return;
    }
    const phones = PhysioDB.getPatientPhones();
    const phone = phones[PhysioDB.sanitizeName(filterName)];
    PhysioPayments.sendWhatsAppInvoice(filterName, cachedPendingListForWA, phone);
  }

  function handleRecentSearch(query) {
    recentSearchQuery = (query || '').trim().toLowerCase();
    recentExtraCount = 0;
    renderUpcomingAndRecent();
  }

  function loadMoreRecent() {
    recentExtraCount += 15;
    renderUpcomingAndRecent();
  }

  // Render Upcoming Appointments & Recent Sessions (Tab 2)
  function renderUpcomingAndRecent() {
    const visits = PhysioDB.getVisits();
    const upcomingDiv = document.getElementById('upcomingList');
    const recentDiv = document.getElementById('recentList');
    if (!upcomingDiv || !recentDiv) return;

    const esc = PhysioDB.escapeHTML;

    // Upcoming Appointments calculation (timezone-safe local date comparison)
    const latestMap = new Map();
    visits.forEach(v => {
      const existing = latestMap.get(v.name);
      const vTime = PhysioDB.parseLocalDate(v.date)?.getTime() || 0;
      const eTime = existing ? (PhysioDB.parseLocalDate(existing.date)?.getTime() || 0) : -1;
      if (!existing || vTime > eTime) {
        latestMap.set(v.name, v);
      }
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let upcoming = [];
    latestMap.forEach(v => {
      if (v.nextAppt) {
        const apptDate = PhysioDB.parseLocalDate(v.nextAppt);
        if (apptDate && apptDate >= today) {
          upcoming.push({ name: v.name, date: apptDate, visit: v });
        }
      }
    });

    upcoming.sort((a, b) => a.date.getTime() - b.date.getTime());
    const top10Upcoming = upcoming.slice(0, 10);

    if (top10Upcoming.length === 0) {
      upcomingDiv.innerHTML = `
      <div class="card" style="text-align:center; padding:20px;">
        <p style="color:var(--text-muted); margin:0; font-size:13.5px;">No upcoming sessions scheduled.</p>
      </div>`;
    } else {
      let upHtml = '';
      const phones = PhysioDB.getPatientPhones();

      top10Upcoming.forEach(item => {
        const d = item.date;
        const dateStr = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', weekday: 'short' });
        const phone = phones[PhysioDB.sanitizeName(item.name)];

        upHtml += `
        <div class="card upcoming-item-card">
          <!-- Row 1: Patient Name & WhatsApp Action Badge (Exact same height as Recent Sessions .badge) -->
          <div class="card-row-head">
            <h4 class="card-item-title">${esc(item.name)}</h4>
            <button class="upcoming-wa-badge" onclick="PhysioPayments.sendAppointmentReminder('${esc(item.name).replace(/'/g, "\\'")}', '${esc(dateStr)}', '${esc(phone || '')}')" title="Send WhatsApp Appointment Reminder">
              ${PhysioPayments.getWhatsAppIconSVG(13)}
              <span>Remind</span>
            </button>
          </div>

          <!-- Row 2: Session Type on its own dedicated full-width line -->
          <div class="card-row-therapy">
            <span class="therapy-pill">🩺 ${esc(item.visit.sessionType || "Physiotherapy Session")}</span>
          </div>

          <!-- Row 3: Meta info with | separators -->
          <div class="card-row-meta">
            <span class="meta-item-highlight">📅 ${esc(dateStr)}</span>
            <span class="meta-sep">|</span>
            <span class="meta-item">📍 ${esc(item.visit.location || "Clinic")}</span>
            <span class="meta-sep">|</span>
            <span class="meta-item" style="color:var(--primary); font-weight:600;">⏳ Scheduled</span>
          </div>
        </div>`;
      });
      upcomingDiv.innerHTML = upHtml;
    }

    // Recent Sessions (Tab 2) - Reverse chronological sort + Search + Pagination
    const sortedVisits = [...visits].sort((a, b) => {
      const da = PhysioDB.parseLocalDate(a.date)?.getTime() || 0;
      const db = PhysioDB.parseLocalDate(b.date)?.getTime() || 0;
      if (db !== da) return db - da;
      if ((b.id || 0) !== (a.id || 0)) return (b.id || 0) - (a.id || 0);
      return (new Date(b.timestamp).getTime() || 0) - (new Date(a.timestamp).getTime() || 0);
    });

    const filteredVisits = recentSearchQuery
      ? sortedVisits.filter(v =>
          (v.name || '').toLowerCase().includes(recentSearchQuery) ||
          (v.sessionType || '').toLowerCase().includes(recentSearchQuery) ||
          (v.location || '').toLowerCase().includes(recentSearchQuery) ||
          (v.date || '').toLowerCase().includes(recentSearchQuery)
        )
      : sortedVisits;

    const recentLimit = 10 + recentExtraCount;
    const visibleRecent = filteredVisits.slice(0, recentLimit);

    let recentHTML = '';

    if (visibleRecent.length === 0) {
      recentHTML = `
      <div class="card" style="text-align:center; padding:24px;">
        <p style="color:var(--text-muted); margin:0; font-size:13.5px;">No matching sessions found.</p>
      </div>`;
    }

    visibleRecent.forEach(v => {
      const d = PhysioDB.parseLocalDate(v.date);
      const dateStr = d ? d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : "No Date";
      const compactTime = formatCompactTime(v.fromTime);
      const timeDisplay = compactTime ? `, ${compactTime}` : '';
      const fee = parseFloat(v.totalFee) || 0;
      const paid = parseFloat(v.amountPaid) || 0;
      const isPaid = paid >= fee && fee > 0;

      recentHTML += `
      <div class="card session-item-card">
        <!-- Row 1: Patient Name & Payment Status Badge or Edit/Delete Cluster -->
        <div class="card-row-head">
          <h4 class="card-item-title">${esc(v.name)}</h4>
          <div class="card-head-actions">
            ${!deleteMode ? `
              <span class="badge ${isPaid ? 'badge-success' : 'badge-danger'}">
                ${isPaid ? '✓ Paid' : 'Due: ₹' + (fee - paid).toLocaleString('en-IN')}
              </span>
            ` : `
              <div class="card-action-cluster">
                <button type="button" class="btn-card-action btn-card-edit" onclick="PhysioClinical.startEditVisit(${Number(v.id)})" title="Edit Session">
                  ✏️
                </button>
                <button type="button" class="btn-card-action btn-card-delete" onclick="PhysioLedger.handleDeleteVisit(${Number(v.id)})" title="Delete Session">
                  🗑️
                </button>
              </div>
            `}
          </div>
        </div>

        <!-- Row 2: Therapy / Session Type (Full width, can have short or long words, never breaks other rows!) -->
        <div class="card-row-therapy">
          <span class="therapy-pill">🩺 ${esc(v.sessionType || "Regular Session")}</span>
        </div>

        <!-- Row 3: Meta details with clean | separators, date, compact From Time, and tabular alignment -->
        <div class="card-row-meta">
          <span class="meta-item">📅 ${esc(dateStr)}${esc(timeDisplay)}</span>
          <span class="meta-sep">|</span>
          <span class="meta-item">📍 ${esc(v.location || "Clinic")}</span>
          <span class="meta-sep">|</span>
          <span class="meta-item">💰 Fee: ₹${fee.toLocaleString('en-IN')}</span>
        </div>
      </div>`;
    });

    if (filteredVisits.length > recentLimit) {
      recentHTML += `
      <div style="text-align: center; margin: 14px 0 6px;">
        <button type="button" class="btn-main btn-secondary" style="width: auto; margin: 0 auto; padding: 9px 20px; font-size: 13px;" onclick="PhysioLedger.loadMoreRecent()">
          Load Older Sessions (${filteredVisits.length - recentLimit} more)
        </button>
      </div>`;
    }

    recentDiv.innerHTML = recentHTML;
  }

  function toggleDeleteMode() {
    deleteMode = !deleteMode;
    const btn = document.getElementById('btnEditRecent');
    if (btn) {
      if (deleteMode) {
        btn.innerHTML = '✓ Done';
        btn.classList.add('active-edit-toggle');
      } else {
        btn.innerHTML = '✏️ Edit';
        btn.classList.remove('active-edit-toggle');
      }
    }
    renderUpcomingAndRecent();
  }

  async function handleDeleteVisit(visitId) {
    const ok = await PhysioApp.showConfirm(
      "Permanently delete this session record? This action synchronizes to the cloud.",
      "Delete Session Record",
      { confirmText: "Delete", danger: true }
    );
    if (!ok) return;

    try {
      await PhysioDB.deleteVisit(visitId);
      PhysioApp.showToast("✓ Record deleted", "info");
      renderUpcomingAndRecent();
    } catch (e) {
      PhysioApp.showToast("Error deleting visit", "error");
    }
  }

  return {
    switchLedgerView,
    renderLedger,
    loadMoreReceived,
    settlePayment,
    dispatchWhatsAppReminder,
    renderUpcomingAndRecent,
    handleRecentSearch,
    loadMoreRecent,
    toggleDeleteMode,
    handleDeleteVisit,
    formatCompactTime,
    isEditMode: () => deleteMode
  };
})();
