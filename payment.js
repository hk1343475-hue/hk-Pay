// =====================================================================
// HK PAY — DEDICATED PAYMENT, P2P & STATEMENT ENGINE (payment.js v5.2.0)
// Features: 4% Commission, P2P Matching, Select Tool, 3-Sec Warning,
// 10-Min Live Timer & Cancel, Buy Orders Statement (Deposit),
// Sell Orders Statement (Withdrawal), and Atomic Admin Verification.
// =====================================================================

export const PAY_CONFIG = {
  COMMISSION_RATE: 0.04,          // 4% fixed order commission
  DEFAULT_BIG_ORDER_LIMIT: 5000,  // >= ₹5000 sidha Admin Wallet mein jayega
  DEFAULT_UPI: "hkpay@upi",
  ORDER_TIMEOUT_MS: 10 * 60 * 1000
};

export function createPaymentEngine(ctx) {
  const {
    auth, db, fs, $, U, toast, esc, nowT, newest, busy, compImg, numId6,
    getProf, getWallets, openAddWallet, onStateUpdate, onAdminErr, reloadAdmin
  } = ctx;

  const {
    doc, setDoc, updateDoc, deleteDoc, collection, addDoc,
    query, where, getDocs, onSnapshot, serverTimestamp, runTransaction
  } = fs;

  const dKey = (u) => "hk_drf_" + u;
  const brk = (a) => (
    a < 200 ? "100-199" :
    a < 300 ? "200-299" :
    a < 500 ? "300-499" :
    a < 1000 ? "500-999" :
    a < 2000 ? "1000-1999" : "2000+"
  );
  const calcComm = (amt) => Number((Number(amt || 0) * PAY_CONFIG.COMMISSION_RATE).toFixed(2));
  const fmtTimer = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  };
  const fmtStamp = (sec, fallbackMs) => {
    const d = sec ? new Date(sec * 1000) : (fallbackMs ? new Date(fallbackMs) : new Date());
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const isDayOffset = (sec, offsetDays) => {
    if (!sec) return false;
    const d = new Date(sec * 1000), t = new Date();
    t.setDate(t.getDate() - offsetDays);
    return d.getFullYear() === t.getFullYear() && d.getMonth() === t.getMonth() && d.getDate() === t.getDate();
  };

  let ords = [];
  let proofs = [];       // Buyer's Buy Orders (Deposit statement)
  let sellProofs = [];   // Seller's P2P Sell Orders (Withdrawal statement)
  let drafts = [];
  let p2pSellers = [];
  let payUpi = localStorage.getItem("hk_pay_upi") || PAY_CONFIG.DEFAULT_UPI;
  let payQr = localStorage.getItem("hk_pay_qr") || "";
  let bigOrderLimit = Number(localStorage.getItem("hk_big_limit") || PAY_CONFIG.DEFAULT_BIG_ORDER_LIMIT) || PAY_CONFIG.DEFAULT_BIG_ORDER_LIMIT;
  let staffUids = [];
  let curProofUpi = payUpi;
  let curProofAmt = "0";
  let oTab = "active";
  let oBrk = "all";
  let sellFilter = "all";
  let pDrf = null;
  let pImg = "";
  let pMap = {};
  let paySubs = [];

  let pendingOrd = null;
  let selectedToolId = "";
  let warnTimer = null;
  let draftTickInt = null;

  function clearWarnTimer() {
    if (warnTimer) { clearInterval(warnTimer); warnTimer = null; }
  }

  function stop() {
    paySubs.forEach((u) => { try { u(); } catch (_) {} });
    paySubs = [];
    clearWarnTimer();
    if (draftTickInt) { clearInterval(draftTickInt); draftTickInt = null; }
    ords = [];
    proofs = [];
    sellProofs = [];
    drafts = [];
    p2pSellers = [];
    pMap = {};
    pendingOrd = null;
  }

  function loadDrafts(uid) {
    try {
      const raw = JSON.parse(localStorage.getItem(dKey(uid)) || "[]");
      const now = Date.now();
      drafts = Array.isArray(raw) ? raw.map((d) => ({
        ...d,
        createdAtMs: Number(d.createdAtMs) || now,
        expiresAt: Number(d.expiresAt) || (now + PAY_CONFIG.ORDER_TIMEOUT_MS)
      })).filter((d) => d.expiresAt > now) : [];
      saveDrafts();
    } catch (_) {
      drafts = [];
    }
  }

  function saveDrafts() {
    if (auth.currentUser) {
      try { localStorage.setItem(dKey(auth.currentUser.uid), JSON.stringify(drafts)); } catch (_) {}
    }
  }

  function tickDraftTimers() {
    if (!drafts.length) return;
    const now = Date.now();
    let expiredAny = false;
    let activeExpired = false;
    drafts = drafts.filter((d) => {
      if (d.expiresAt <= now) {
        expiredAny = true;
        if (d.draftId === pDrf) activeExpired = true;
        return false;
      }
      return true;
    });

    if (expiredAny) {
      saveDrafts();
      if (activeExpired) {
        pDrf = null;
        U.cm("submit-proof-modal");
      }
      toast("⏱ 10-minute order timer khatam ho gaya — unpaid draft auto-cancel ho gaya.", "error");
      drawOrders();
      drawBuyStatement();
      onStateUpdate();
      return;
    }

    drafts.forEach((d) => {
      const txt = "⏱ " + fmtTimer(d.expiresAt - now);
      document.querySelectorAll('[data-tid="' + d.draftId + '"]').forEach((el) => {
        el.textContent = txt;
      });
      if (d.draftId === pDrf) {
        const mb = $("proof-timer-badge");
        if (mb) mb.textContent = txt;
      }
    });
  }

  function start(uid) {
    stop();
    loadDrafts(uid);
    draftTickInt = setInterval(tickDraftTimers, 1000);

    paySubs.push(onSnapshot(query(collection(db, "orders"), where("isActive", "==", true)), (s) => {
      ords = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort(newest);
      drawOrders();
    }, () => {}));

    paySubs.push(onSnapshot(query(collection(db, "orderProofs"), where("ownerUid", "==", uid)), (s) => {
      proofs = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort(newest);
      onStateUpdate();
    }, () => {}));

    paySubs.push(onSnapshot(query(collection(db, "orderProofs"), where("receiverUid", "==", uid)), (s) => {
      sellProofs = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort(newest);
      drawSellStatement();
    }, () => {}));

    paySubs.push(onSnapshot(query(collection(db, "p2pSellers"), where("active", "==", true)), (s) => {
      p2pSellers = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    }, () => {}));
  }

  function applyConfig(d) {
    if (!d) return;
    if (d.paymentUpi) {
      payUpi = String(d.paymentUpi).trim();
      localStorage.setItem("hk_pay_upi", payUpi);
    }
    if (typeof d.paymentQrImg === "string") {
      payQr = d.paymentQrImg;
      localStorage.setItem("hk_pay_qr", payQr);
    }
    if (Number(d.bigOrderLimit) > 0) {
      bigOrderLimit = Number(d.bigOrderLimit);
      localStorage.setItem("hk_big_limit", String(bigOrderLimit));
    }
    if (Array.isArray(d.staffUids)) {
      staffUids = d.staffUids.filter(Boolean);
    }
    syncInputs();
  }

  function syncInputs() {
    const u = $("admin-upi-id");
    if (u && document.activeElement !== u) u.value = payUpi;
    const bl = $("admin-big-limit");
    if (bl && document.activeElement !== bl) bl.value = bigOrderLimit;
    const su = $("admin-staff-uids");
    if (su && document.activeElement !== su) su.value = staffUids.join(", ");
  }

  function getStats() {
    const appOrders = proofs.filter((p) => p.kind !== "task" && p.status === "approved");
    const penOrders = proofs.filter((p) => p.kind !== "task" && p.status === "pending");
    const depSum = appOrders.reduce((s, p) => s + Number(p.amount || 0), 0);
    const todayVol = appOrders.filter((p) => isDayOffset(p.createdAt?.seconds, 0)).reduce((s, p) => s + Number(p.amount || 0), 0);
    const yestVol = appOrders.filter((p) => isDayOffset(p.createdAt?.seconds, 1)).reduce((s, p) => s + Number(p.amount || 0), 0);
    const orderCommSum = appOrders.reduce((s, p) => s + Number(p.bonus || 0), 0);
    const penAmt = penOrders.reduce((s, p) => s + Number(p.amount || 0), 0) + drafts.reduce((s, d) => s + Number(d.amount || 0), 0);
    const penCnt = penOrders.length + drafts.length;
    return {
      depSum,
      todayVol,
      yestVol,
      orderCommSum,
      penAmt,
      penCnt,
      approvedOrderCount: appOrders.length,
      bigOrderLimit,
      payUpi
    };
  }

  function getHomeTxItems(userTxs) {
    const orderRows = proofs.filter((p) => p.kind !== "task").slice(0, 5).map((p) => ({
      title: "Deposit INR",
      time: fmtStamp(p.createdAt?.seconds),
      amount: Number(p.amount || 0),
      status: p.status === "approved" ? "Completed" : (p.status === "rejected" ? "Close" : "Pending"),
      ok: p.status === "approved"
    }));
    if (orderRows.length) return orderRows;
    return (userTxs || []).slice(0, 5).map((t) => ({
      title: t.title || "HK Pay",
      time: t.time || "",
      amount: Number(t.amount || 0),
      status: t.status || "Completed",
      ok: t.type === "credit"
    }));
  }

  function getMyUpi() {
    const wlts = getWallets().filter((x) => x.enabled !== false);
    const w = wlts.find((x) => x.isPrimary && x.type !== "Bank Account") || wlts.find((x) => x.type !== "Bank Account");
    return w ? String(w.upiOrAccount || "").trim() : "";
  }

  async function syncMySellerPool() {
    const prof = getProf();
    if (!auth.currentUser || !prof) return;
    const sellingOn = Boolean(prof.sellingActive);
    const u = auth.currentUser.uid;
    const upi = getMyUpi();
    const sid = /^\d{6}$/.test(String(prof.shortUid || "")) ? String(prof.shortUid) : numId6(u);
    if (sellingOn && upi) {
      try {
        await setDoc(doc(db, "p2pSellers", u), {
          ownerUid: u,
          shortUid: sid,
          name: prof.name || "HK User",
          mobile: prof.mobile || "",
          upi,
          availableBalance: Number(prof.balance || 0),
          active: true,
          updatedAt: serverTimestamp()
        }, { merge: true });
      } catch (_) {}
    }
  }

  function updateSellUI(bal) {
    const prof = getProf();
    const sellingOn = Boolean(prof?.sellingActive);
    const myUpi = getMyUpi();
    const sb = $("btn-sell-toggle"), sn = $("sell-status-note");
    const blEl = $("st-big-limit");
    if (blEl) blEl.textContent = bigOrderLimit.toLocaleString("en-IN");
    if (!sb || !sn) return;
    if (sellingOn) {
      sb.textContent = "Selling Active ✓ (Tap to Close)";
      sb.className = "btn bp";
      sb.style.padding = "14px";
      sb.style.fontSize = "15px";
      sn.innerHTML = "🟢 <b>P2P Selling ON</b> · Receiving UPI: <b class='mono tgr'>" + esc(myUpi || "Add UPI") + "</b> · Pool Balance: <b>₹" + Number(bal || 0).toFixed(2) + "</b>";
    } else {
      sb.textContent = "Closed Selling (Tap to Start)";
      sb.className = "btn by";
      sb.style.padding = "14px";
      sb.style.fontSize = "15px";
      sn.innerHTML = "Selling OFF hai. ON karne par aapka Primary UPI chhote P2P orders (&lt; ₹<span id='st-big-limit'>" + bigOrderLimit.toLocaleString("en-IN") + "</span>) receive karega.";
    }
  }

  function pickReceiver(amt) {
    if (amt >= bigOrderLimit) {
      return {
        receiverType: "admin",
        receiverUid: "",
        receiverName: "HK Pay Official (Big Order)",
        receiverShortUid: "ADMIN",
        receiverUpi: payUpi || PAY_CONFIG.DEFAULT_UPI,
        receiverQr: payQr || ""
      };
    }
    const myUid = auth.currentUser?.uid || "";
    const cands = p2pSellers.filter((s) =>
      s.active &&
      s.ownerUid &&
      s.ownerUid !== myUid &&
      Number(s.availableBalance || 0) >= amt &&
      String(s.upi || "").trim().length >= 4
    );
    if (cands.length) {
      cands.sort((a, b) =>
        ((a.lastMatchedAt?.seconds || 0) - (b.lastMatchedAt?.seconds || 0)) ||
        (Number(b.availableBalance || 0) - Number(a.availableBalance || 0))
      );
      const sel = cands[0];
      return {
        receiverType: "p2p",
        receiverUid: sel.ownerUid,
        receiverName: sel.name || "HK Seller",
        receiverShortUid: sel.shortUid || "",
        receiverUpi: String(sel.upi).trim(),
        receiverQr: ""
      };
    }
    return {
      receiverType: "admin",
      receiverUid: "",
      receiverName: "HK Pay Official",
      receiverShortUid: "ADMIN",
      receiverUpi: payUpi || PAY_CONFIG.DEFAULT_UPI,
      receiverQr: payQr || ""
    };
  }

  // ---- Buy Orders Statement (Deposit click — Video 00:34 - 00:40) ----
  function drawBuyStatement() {
    const el = $("buy-orders-statement-list");
    if (!el) return;
    const daysVal = $("buy-filter-days")?.value || "30";
    const statusVal = $("buy-filter-status")?.value || "all";
    const cutoff = daysVal === "all" ? 0 : (Date.now() - Number(daysVal) * 86400000);

    const items = [
      ...drafts.map((d) => ({
        code: d.code,
        amount: Number(d.amount || 0),
        bonus: Number(d.bonus || calcComm(d.amount)),
        tsMs: Number(d.createdAtMs || Date.now()),
        tsTxt: fmtStamp(0, d.createdAtMs),
        st: "pending"
      })),
      ...proofs.filter((p) => p.kind !== "task").map((p) => ({
        code: p.orderCode || p.orderId || p.id.slice(-6).toUpperCase(),
        amount: Number(p.amount || 0),
        bonus: Number(p.bonus || calcComm(p.amount)),
        tsMs: (p.createdAt?.seconds || 0) * 1000,
        tsTxt: fmtStamp(p.createdAt?.seconds),
        st: p.status === "approved" ? "completed" : (p.status === "rejected" ? "close" : "pending")
      }))
    ].filter((x) => {
      if (cutoff && x.tsMs && x.tsMs < cutoff) return false;
      if (statusVal !== "all" && x.st !== statusVal) return false;
      return true;
    }).sort((a, b) => b.tsMs - a.tsMs);

    el.innerHTML = items.length ? items.map((x) => {
      const pillCls = x.st === "completed" ? "st-ok" : (x.st === "close" ? "st-bad" : "st-pen");
      const pillTxt = x.st === "completed" ? "• Completed" : (x.st === "close" ? "• Close" : "• Pending");
      const tot = x.amount + x.bonus;
      return `<div class="st-card">
        <div class="row" style="border-bottom:1px solid #f1f5f9;padding-bottom:7px">
          <span class="xs mu mono">${esc(x.tsTxt)}</span>
          <span class="st-pill ${pillCls}">${pillTxt}</span>
        </div>
        <div class="row" style="align-items:flex-end">
          <div class="sp2" style="gap:4px;font-size:13px">
            <div><span class="mu">Total Price :</span> <b>₹ ${x.amount.toFixed(2)}</b></div>
            <div><span class="mu">Cashback :</span> <b class="tgr">₹ ${x.bonus.toFixed(2)}</b></div>
            <div><span class="mu">Total Get :</span> <b>₹ ${tot.toFixed(2)}</b></div>
            <div><span class="mu">Code :</span> <b class="mono">${esc(x.code)}</b> <button type="button" class="cp-mini" data-copy-txt="${esc(x.code)}">❐</button></div>
          </div>
          <span class="inr-tag">INR</span>
        </div>
      </div>`;
    }).join("") : '<div class="card mu" style="text-align:center;padding:26px 14px">No buy orders found for this filter.</div>';
  }

  // ---- Sell Orders Statement (Withdrawal click — Video 00:44 - 00:58) ----
  function drawSellStatement() {
    const el = $("sell-orders-statement-list");
    if (!el) return;
    const prof = getProf();
    const p2pCodes = new Set();
    const fromP2P = sellProofs.map((p) => {
      const code = p.orderCode || p.orderId || p.id.slice(-6).toUpperCase();
      p2pCodes.add(code);
      const st = p.status === "approved" ? "success" : (p.status === "rejected" ? "timeout" : "submitted");
      return {
        code,
        amount: Number(p.amount || 0),
        tsMs: (p.createdAt?.seconds || 0) * 1000,
        tsTxt: fmtStamp(p.createdAt?.seconds),
        st
      };
    });

    const txs = Array.isArray(prof?.transactions) ? prof.transactions : [];
    const fromDebits = txs.filter((t) => t.type === "debit" && Number(t.amount || 0) > 0).map((t, idx) => {
      const m = String(t.title || "").match(/#([A-Za-z0-9_-]+)/);
      const code = m ? m[1] : ("WD-" + (1000 + idx));
      if (p2pCodes.has(code)) return null;
      return {
        code,
        amount: Number(t.amount || 0),
        tsMs: Date.now() - (idx + 1) * 60000,
        tsTxt: t.time || fmtStamp(0),
        st: /reject|timeout|fail/i.test(String(t.status || "")) ? "timeout" : "success"
      };
    }).filter(Boolean);

    const all = [...fromP2P, ...fromDebits]
      .filter((x) => sellFilter === "all" || x.st === sellFilter)
      .sort((a, b) => b.tsMs - a.tsMs);

    el.innerHTML = all.length ? all.map((x) => {
      const pillCls = x.st === "success" ? "st-ok" : (x.st === "timeout" ? "st-bad" : (x.st === "submitted" ? "st-pen" : "st-sub"));
      const pillTxt = x.st === "success" ? "• Success" : (x.st === "timeout" ? "• Timeout" : (x.st === "submitted" ? "• Submitted" : "• Pending"));
      return `<div class="st-card">
        <div class="row">
          <div class="xs"><span class="mu">code:</span> <b class="mono" style="font-size:12.5px">${esc(x.code)}</b> <button type="button" class="cp-mini" data-copy-txt="${esc(x.code)}">❐</button></div>
          <span class="st-pill ${pillCls}">${pillTxt}</span>
        </div>
        <div class="sell-amt-bar">₹ ${x.amount.toLocaleString("en-IN")}</div>
        <div class="row">
          <span class="xs mu mono">${esc(x.tsTxt)}</span>
          <span class="inr-tag">Sell</span>
        </div>
      </div>`;
    }).join("") : '<div class="card mu" style="text-align:center;padding:26px 14px">No sell orders in this status.</div>';
  }

  function setOrderTab(t) {
    oTab = t;
    ["active", "pending", "processed"].forEach((k) => {
      const el = $("order-tab-" + k);
      if (el) el.classList.toggle("on", k === t);
    });
    const bw = $("order-bracket-wrap");
    if (bw) bw.classList.toggle("hidden", t !== "active");
    drawOrders();
  }

  function drawOrders() {
    const el = $("orders-list");
    if (!el) return;
    if (oTab === "active") {
      let ls = ords.map((o) => {
        const am = Number(o.amount || 0), bn = calcComm(am);
        return { ...o, amount: am, bonus: bn, code: o.code || ("HK-" + o.id.slice(-4).toUpperCase()), method: o.method || "UPI", bracket: brk(am) };
      });
      if (oBrk !== "all") ls = ls.filter((o) => o.bracket === oBrk);
      el.innerHTML = ls.length ? ls.map((o) =>
        `<div class="card sp2">
          <div class="row"><div style="font-size:15.5px;font-weight:900">Order amount: <span class="tgr">${o.amount.toFixed(2)}</span></div><span class="xs mu mono">#${esc(o.code)}</span></div>
          <div class="row">
            <div class="sp2" style="gap:3px">
              <div class="xs mu">Method: <b style="color:var(--tx)">${esc(o.method)}</b></div>
              <div class="xs mu">Reward: <b class="tgr">${o.bonus.toFixed(2)}</b></div>
            </div>
            <div style="text-align:right">
              <button type="button" class="btn bp bsm" style="padding:8px 22px;font-size:13px" data-ao="${esc(o.id)}">Receive</button>
              <div class="xs" style="margin-top:5px;font-weight:800">Final: <span class="tgr">${(o.amount + o.bonus).toFixed(2)} INR</span></div>
            </div>
          </div>
        </div>`
      ).join("") : '<div class="card mu" style="text-align:center">No active orders in this range.</div>';
    } else if (oTab === "pending") {
      const now = Date.now();
      const rev = proofs.filter((p) => p.kind !== "task" && p.status === "pending");
      const hd = drafts.map((d) => {
        const rem = fmtTimer((d.expiresAt || now) - now);
        return `<div class="card sp2" style="border-color:var(--gd)"><div class="row"><b class="mono xs">#${esc(d.code)}</b><span class="timer-pill" data-tid="${esc(d.draftId)}">⏱ ${rem}</span></div><div class="row"><div><b style="font-size:15px">₹${Number(d.amount).toLocaleString("en-IN")}</b> <span class="xs tgd">(+₹${Number(d.bonus).toFixed(2)})</span><div class="xs mu" style="margin-top:2px">Tool: ${esc(d.payerTool || "UPI")}</div></div><div class="flex" style="gap:6px"><button type="button" class="btn br bsm" style="padding:7px 11px" data-cd="${esc(d.draftId)}">Cancel</button><button type="button" class="btn bp bsm" data-ud="${esc(d.draftId)}">Upload Voucher</button></div></div></div>`;
      }).join("");
      const hr = rev.map((p) =>
        `<div class="card sp2" style="border-color:var(--sk)"><div class="row"><b class="mono xs">#${esc(p.orderCode || p.orderId)}</b><span class="badge b-sk">Under Review</span></div><div class="row"><b>₹${Number(p.amount || 0).toLocaleString("en-IN")}</b><span class="xs mu">UTR: <b class="mono">${esc(p.utr)}</b></span></div></div>`
      ).join("");
      el.innerHTML = (hd + hr) || '<div class="card mu" style="text-align:center">No pending orders.</div>';
    } else {
      const dn = proofs.filter((p) => p.kind !== "task" && (p.status === "approved" || p.status === "rejected"));
      el.innerHTML = dn.length ? dn.map((p) => {
        const ok = p.status === "approved";
        const tot = Number(p.amount || 0) + calcComm(p.amount);
        return `<div class="card row"><div><div class="mono xs mu">#${esc(p.orderCode || p.orderId)} · ${esc(p.utr || "")}</div><b>₹${Number(p.amount || 0).toLocaleString("en-IN")}</b><div class="xs ${ok ? "tgr" : "ter"}" style="font-weight:800">${ok ? "Credited +₹" + tot.toFixed(2) : "Rejected"}</div></div><span class="badge ${ok ? "b-gr" : "b-er"}">${ok ? "Approved" : "Rejected"}</span></div>`;
      }).join("") : '<div class="card mu" style="text-align:center">No processed orders yet.</div>';
    }
  }

  // ---- Select Tool -> 3-Sec Warning -> 10-Min Voucher Modal ----
  function renderToolChoices() {
    const wlts = getWallets().filter((w) => w.enabled !== false);
    if (!wlts.some((w) => w.id === selectedToolId)) {
      const prim = wlts.find((w) => w.isPrimary) || wlts[0];
      selectedToolId = prim ? prim.id : "";
    }
    $("tool-select-list").innerHTML = wlts.map((w) => {
      const sel = w.id === selectedToolId;
      const valTxt = w.type === "Bank Account" && String(w.upiOrAccount).length > 4
        ? "A/C ••••" + String(w.upiOrAccount).slice(-4)
        : (w.upiOrAccount || "");
      return `<div class="tool-opt ${sel ? "sel" : ""}" data-pick-tool="${esc(w.id)}"><div class="f1"><div class="flex" style="gap:6px"><b style="font-size:13px">${esc(w.label || w.type)}</b>${w.isPrimary ? '<span class="badge b-gr">Primary</span>' : ""}</div><div class="mono xs mu" style="margin-top:2px">${esc(valTxt)}</div></div><span class="tool-radio"></span></div>`;
    }).join("");
  }

  function openSelectTool(o) {
    const wlts = getWallets().filter((w) => w.enabled !== false);
    if (!wlts.length) {
      toast("Pehle Tool tab mein apna active UPI/Bank add karein!", "error");
      U.nav("add-tool");
      return;
    }
    pendingOrd = o;
    const am = Number(o.amount || 0), bn = calcComm(am);
    $("tool-order-summary").textContent = "Order #" + (o.code || o.id.slice(-4).toUpperCase()) + " · ₹" + am.toLocaleString("en-IN") + " (+₹" + bn.toFixed(2) + ")";
    renderToolChoices();
    U.om("select-tool-modal");
  }

  function openWarnModal() {
    if (!pendingOrd) return;
    const w = getWallets().find((x) => x.id === selectedToolId) || getWallets()[0];
    if (!w) return toast("Please select a payment tool.", "error");

    U.cm("select-tool-modal");
    const am = Number(pendingOrd.amount || 0);
    $("warn-order-amt").textContent = "₹" + am.toLocaleString("en-IN");
    $("warn-tool-name").textContent = (w.label || w.type) + " (" + (w.upiOrAccount || "") + ")";

    clearWarnTimer();
    let sec = 3;
    const btn = $("btn-warn-confirm");
    btn.disabled = true;
    btn.textContent = "Read Details (" + sec + "s)";
    U.om("order-warn-modal");

    warnTimer = setInterval(() => {
      sec--;
      if (sec <= 0) {
        clearWarnTimer();
        btn.disabled = false;
        btn.textContent = "I Understand, Proceed";
      } else {
        btn.textContent = "Read Details (" + sec + "s)";
      }
    }, 1000);
  }

  function openProofModal(d) {
    pDrf = d.draftId;
    pImg = "";
    const amtNum = Number(d.amount || 0);
    curProofAmt = amtNum.toFixed(2);
    $("proof-modal-subtitle").textContent = "Order #" + d.code + " · ₹" + amtNum.toLocaleString("en-IN");
    $("proof-timer-badge").textContent = "⏱ " + fmtTimer((d.expiresAt || Date.now()) - Date.now());
    $("proof-payer-tool").textContent = "Via: " + (d.payerTool || "UPI");

    const rUpi = d.receiverUpi || payUpi || PAY_CONFIG.DEFAULT_UPI;
    const isP2P = d.receiverType === "p2p";
    const rName = d.receiverName || (isP2P ? "P2P Seller" : "HK Pay Official");
    curProofUpi = rUpi;

    const rb = $("proof-receiver-badge");
    rb.className = "badge " + (isP2P ? "b-sk" : "b-gr");
    rb.textContent = isP2P
      ? ("P2P: " + rName + (d.receiverShortUid ? " (" + d.receiverShortUid + ")" : ""))
      : ("Admin: " + rName);

    $("proof-qr-amt").textContent = "₹" + curProofAmt;
    $("proof-qr-upi").textContent = rUpi;

    const upiUrl = "upi://pay?pa=" + encodeURIComponent(rUpi) +
      "&pn=" + encodeURIComponent(rName) +
      "&am=" + encodeURIComponent(curProofAmt) +
      "&cu=INR&tn=" + encodeURIComponent("Order " + d.code);

    const customQr = (!isP2P && (d.receiverQr || payQr)) || "";
    $("proof-qr-img").src = customQr || ("https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=" + encodeURIComponent(upiUrl));
    $("btn-go-pay").href = upiUrl;

    $("proof-utr-input").value = "";
    $("proof-file-input").value = "";
    $("proof-pin-input").value = "";
    $("proof-file-preview").classList.add("hidden");
    U.om("submit-proof-modal");
  }

  function cancelDraft(draftId) {
    drafts = drafts.filter((x) => x.draftId !== draftId);
    saveDrafts();
    if (pDrf === draftId) {
      pDrf = null;
      U.cm("submit-proof-modal");
    }
    drawOrders();
    drawBuyStatement();
    onStateUpdate();
    toast("Order cancel ho gaya.");
  }

  // ---- Admin Payment Renderers ----
  async function loadAdminPendingProofs() {
    const pS = await getDocs(collection(db, "orderProofs"));
    pMap = {};
    const pp = pS.docs.map((d) => ({ id: d.id, ...d.data() })).filter((p) => p.status === "pending").sort(newest);
    $("admin-pending-ord-count").textContent = pp.length + " Pending";
    $("admin-orders-verify-list").innerHTML = pp.length ? pp.map((p) => {
      pMap[p.id] = p;
      const isP2P = p.receiverType === "p2p";
      const recTxt = isP2P
        ? ("P2P Seller: " + esc(p.receiverName || "User") + " (" + esc(p.receiverUpi || "") + ")")
        : ("ADMIN WALLET (" + esc(p.receiverUpi || payUpi) + ")");
      const toolLine = p.payerTool ? (" · Tool: <b>" + esc(p.payerTool) + "</b>") : "";
      return `<div class="card-sm sp2" style="border-color:${isP2P ? "rgba(37,99,235,.4)" : "rgba(14,168,96,.4)"}"><div class="row xs"><b>#${esc(p.orderCode || p.orderId)} · ₹${Number(p.amount || 0).toLocaleString("en-IN")}</b><span class="badge ${isP2P ? "b-sk" : "b-gr"}">${isP2P ? "P2P" : "ADMIN"}</span></div><div class="xs mu">Buyer: <b>${esc(p.userName || "")}</b> (+91 ${esc(p.mobile || "")})${toolLine}<br/>Receiver: <b style="color:var(--tx)">${recTxt}</b><br/>UTR: <b class="mono tgr">${esc(p.utr)}</b> · Bonus: <b class="tgd">+₹${calcComm(p.amount).toFixed(2)}</b></div><div class="flex">${p.proofImg ? `<button type="button" class="btn bsec bsm" data-ai="${esc(p.id)}">View</button>` : ""}<button type="button" class="btn bp bsm f1" data-av="${esc(p.id)}" data-r="1">✓ Real</button><button type="button" class="btn br bsm f1" data-av="${esc(p.id)}" data-r="0">✕ Fake</button></div></div>`;
    }).join("") : '<div class="card-sm mu">No pending proofs.</div>';
  }

  function renderAdminOrdersAndSellers(oDocs, sDocs) {
    const ao = oDocs.map((d) => ({ id: d.id, ...d.data() })).sort(newest);
    $("admin-manage-orders-list").innerHTML = ao.length ? ao.map((o) => {
      const big = Number(o.amount || 0) >= bigOrderLimit;
      return `<div class="card-sm row"><div><b style="font-size:12px">#${esc(o.code || o.id.slice(-4))} · ₹${Number(o.amount || 0)}</b> <span class="badge ${big ? "b-gd" : "b-sk"}">${big ? "ADMIN" : "P2P"}</span></div><div class="flex" style="gap:5px"><button type="button" class="badge ${o.isActive ? "b-gr" : "b-er"}" style="border:0;cursor:pointer" data-at="${esc(o.id)}" data-nx="${o.isActive ? "0" : "1"}">${o.isActive ? "ON" : "OFF"}</button><button type="button" class="badge b-er" style="border:0;cursor:pointer" data-ad="${esc(o.id)}">✕</button></div></div>`;
    }).join("") : '<div class="card-sm mu">No orders yet.</div>';

    const actS = sDocs.map((d) => ({ id: d.id, ...d.data() })).filter((s) => s.active);
    $("admin-sellers-count").textContent = actS.length + " Online";
    $("admin-sellers-list").innerHTML = actS.length ? actS.map((s) =>
      `<div class="card-sm row"><div class="f1"><div class="tr" style="font-size:12px;font-weight:700">${esc(s.name)} <span class="xs mu">(${esc(s.shortUid || "")})</span></div><div class="mono xs tgr">${esc(s.upi)}</div></div><div class="flex shrink0"><b style="font-size:12px">₹${Number(s.availableBalance || 0).toFixed(2)}</b><button type="button" class="btn by bsm" style="color:#111827;padding:5px 10px" data-settle-u="${esc(s.ownerUid)}" data-settle-amt="${Number(s.availableBalance || 0).toFixed(2)}">Settle</button></div></div>`
    ).join("") : '<div class="card-sm mu">Koi user abhi P2P Selling ON nahi kiya hai (Admin UPI use hoga).</div>';
  }

  // ---- Wire DOM Listeners ----
  $("buy-filter-days")?.addEventListener("change", drawBuyStatement);
  $("buy-filter-status")?.addEventListener("change", drawBuyStatement);

  document.querySelectorAll("[data-sell-filter]").forEach((b) =>
    b.addEventListener("click", () => {
      sellFilter = b.dataset.sellFilter;
      document.querySelectorAll("[data-sell-filter]").forEach((x) => x.classList.toggle("on", x.dataset.sellFilter === sellFilter));
      drawSellStatement();
    })
  );

  document.querySelectorAll("[data-order-tab]").forEach((b) =>
    b.addEventListener("click", () => setOrderTab(b.dataset.orderTab))
  );

  document.querySelectorAll("#order-bracket-wrap .pill").forEach((p) =>
    p.addEventListener("click", () => {
      oBrk = p.dataset.bracket;
      document.querySelectorAll("#order-bracket-wrap .pill").forEach((x) => x.classList.toggle("on", x.dataset.bracket === oBrk));
      drawOrders();
    })
  );

  $("orders-list").addEventListener("click", (e) => {
    const ao = e.target.closest("[data-ao]");
    const ud = e.target.closest("[data-ud]");
    const cd = e.target.closest("[data-cd]");
    if (ao) {
      const o = ords.find((x) => x.id === ao.dataset.ao);
      if (o) openSelectTool(o);
    } else if (ud) {
      const d = drafts.find((x) => x.draftId === ud.dataset.ud);
      if (d) openProofModal(d);
    } else if (cd) {
      cancelDraft(cd.dataset.cd);
    }
  });

  $("tool-select-list").addEventListener("click", (e) => {
    const it = e.target.closest("[data-pick-tool]");
    if (!it) return;
    selectedToolId = it.dataset.pickTool;
    renderToolChoices();
  });

  $("btn-tool-add-new").addEventListener("click", () => {
    U.cm("select-tool-modal");
    U.nav("add-tool");
  });

  $("btn-tool-next").addEventListener("click", openWarnModal);

  $("btn-warn-close").addEventListener("click", () => {
    clearWarnTimer();
    U.cm("order-warn-modal");
  });

  $("btn-warn-confirm").addEventListener("click", () => {
    if (!pendingOrd) return;
    clearWarnTimer();
    U.cm("order-warn-modal");
    const o = pendingOrd;
    pendingOrd = null;
    const w = getWallets().find((x) => x.id === selectedToolId) || getWallets()[0];
    const am = Number(o.amount || 0), bn = calcComm(am), rec = pickReceiver(am);
    const now = Date.now();
    const it = {
      draftId: "DRF-" + now,
      orderId: o.id,
      code: o.code || ("HK-" + o.id.slice(-4).toUpperCase()),
      amount: am,
      bonus: bn,
      method: o.method || "UPI",
      payerTool: w ? ((w.label || w.type) + " · " + (w.upiOrAccount || "")) : "UPI",
      createdAtMs: now,
      expiresAt: now + PAY_CONFIG.ORDER_TIMEOUT_MS,
      ...rec
    };
    drafts.unshift(it);
    saveDrafts();
    setOrderTab("pending");
    drawBuyStatement();
    onStateUpdate();
    openProofModal(it);
  });

  $("btn-cancel-draft").addEventListener("click", () => {
    if (pDrf) cancelDraft(pDrf);
  });

  $("btn-copy-amt").addEventListener("click", () => U.cp(curProofAmt, "Exact amount copied!"));
  $("btn-copy-upi").addEventListener("click", () => U.cp(curProofUpi || payUpi || PAY_CONFIG.DEFAULT_UPI, "UPI ID copied!"));

  $("proof-file-input").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      let d = await compImg(f, 640, 0.55);
      if (d.length > 5e5) d = await compImg(f, 480, 0.4);
      pImg = d;
      $("proof-file-preview").src = d;
      $("proof-file-preview").classList.remove("hidden");
    } catch (_) {
      toast("Image failed", "error");
    }
  });

  $("form-proof").addEventListener("submit", async (e) => {
    e.preventDefault();
    const prof = getProf();
    const d = drafts.find((x) => x.draftId === pDrf);
    if (!d || !auth.currentUser || !prof) return toast("Order expire ho chuka hai.", "error");
    if (Date.now() >= d.expiresAt) {
      cancelDraft(d.draftId);
      return toast("⏱ Time khatam ho gaya!", "error");
    }
    if ($("proof-pin-input").value.trim() !== (prof.appPin || "123456")) {
      return toast("Galat 6-digit Payment PIN! (Default: 123456)", "error");
    }
    const b = $("btn-proof-submit");
    busy(b, true, "Uploading...");
    try {
      await addDoc(collection(db, "orderProofs"), {
        ownerUid: auth.currentUser.uid,
        mobile: prof.mobile,
        userName: prof.name || "HK User",
        orderId: d.orderId,
        orderCode: d.code,
        kind: "order",
        method: d.method,
        payerTool: d.payerTool || "",
        amount: Number(d.amount),
        bonus: Number(d.bonus),
        receiverType: d.receiverType || "admin",
        receiverUid: d.receiverUid || "",
        receiverName: d.receiverName || "HK Pay Official",
        receiverShortUid: d.receiverShortUid || "ADMIN",
        receiverUpi: d.receiverUpi || payUpi || PAY_CONFIG.DEFAULT_UPI,
        utr: $("proof-utr-input").value.trim(),
        proofImg: pImg || "",
        status: "pending",
        createdAt: serverTimestamp()
      });
      drafts = drafts.filter((x) => x.draftId !== d.draftId);
      saveDrafts();
      pDrf = null;
      U.cm("submit-proof-modal");
      toast("Voucher sent to Admin Panel!");
    } catch (err) {
      toast(err.message || "Submit failed", "error");
    } finally {
      busy(b, false);
    }
  });

  $("btn-sell-toggle").addEventListener("click", async () => {
    const prof = getProf();
    if (!auth.currentUser || !prof) return;
    const u = auth.currentUser.uid, upi = getMyUpi(), nx = !Boolean(prof.sellingActive);
    if (nx && !upi) {
      toast("Selling ON karne ke liye pehle Tool mein apna active UPI ID add karein!", "error");
      U.nav("add-tool");
      return;
    }
    const sid = /^\d{6}$/.test(String(prof.shortUid || "")) ? String(prof.shortUid) : numId6(u);
    const b = $("btn-sell-toggle");
    busy(b, true, "Updating...");
    try {
      await updateDoc(doc(db, "users", u), { sellingActive: nx, updatedAt: serverTimestamp() });
      await setDoc(doc(db, "p2pSellers", u), {
        ownerUid: u,
        shortUid: sid,
        name: prof.name || "HK User",
        mobile: prof.mobile || "",
        upi: upi || "",
        availableBalance: Number(prof.balance || 0),
        active: nx,
        updatedAt: serverTimestamp()
      }, { merge: true });
      toast(nx ? "🟢 P2P Selling ON! Ab aapka UPI small orders receive karega." : "Selling Closed.");
    } catch (err) {
      toast(err.message || "Selling update failed (Rules publish karein).", "error");
    } finally {
      busy(b, false);
    }
  });

  // ---- Admin Payment Actions ----
  $("admin-ord-amount").addEventListener("input", () => {
    const a = Number($("admin-ord-amount").value || 0);
    if (a > 0) $("admin-ord-bonus").value = calcComm(a).toFixed(2);
  });

  $("form-admin-order").addEventListener("submit", async (e) => {
    e.preventDefault();
    const amt = Number($("admin-ord-amount").value);
    const bn = calcComm(amt);
    const md = $("admin-ord-method").value;
    const code = "HK-" + Math.floor(1000 + Math.random() * 9000);
    const b = $("btn-admin-publish");
    busy(b, true, "...");
    try {
      await addDoc(collection(db, "orders"), { code, amount: amt, bonus: bn, method: md, isActive: true, createdAt: serverTimestamp() });
      $("form-admin-order").reset();
      toast("Order #" + code + " published!");
      await reloadAdmin();
    } catch (err) { onAdminErr(err); } finally { busy(b, false); }
  });

  $("admin-manage-orders-list").addEventListener("click", async (e) => {
    const tg2 = e.target.closest("[data-at]"), dl2 = e.target.closest("[data-ad]");
    try {
      if (tg2) { await updateDoc(doc(db, "orders", tg2.dataset.at), { isActive: tg2.dataset.nx === "1" }); await reloadAdmin(); }
      else if (dl2) { await deleteDoc(doc(db, "orders", dl2.dataset.ad)); await reloadAdmin(); }
    } catch (err) { onAdminErr(err); }
  });

  $("admin-orders-verify-list").addEventListener("click", async (e) => {
    const ib = e.target.closest("[data-ai]"), vb = e.target.closest("[data-av]");
    if (ib) {
      const p = pMap[ib.dataset.ai];
      if (p?.proofImg) { $("admin-lightbox-img").src = p.proofImg; U.om("proof-preview-modal"); }
      return;
    }
    if (!vb) return;
    const real = vb.dataset.r === "1", pid = vb.dataset.av;
    busy(vb, true, "...");
    try {
      const pR = doc(db, "orderProofs", pid);
      const prof = getProf();
      await runTransaction(db, async (tx) => {
        const ps = await tx.get(pR);
        if (!ps.exists()) throw new Error("Proof nahi mila.");
        const p = ps.data();
        if (p.status !== "pending") throw new Error("Already processed.");

        const uR = doc(db, "users", p.ownerUid), us = await tx.get(uR);
        if (!us.exists()) throw new Error("Buyer nahi mila.");
        const u = us.data();
        const bSelR = doc(db, "p2pSellers", p.ownerUid), bSelS = await tx.get(bSelR);

        const isP2P = p.receiverType === "p2p" && p.receiverUid && p.receiverUid !== p.ownerUid;
        let sR = null, sS = null, sSelR = null, sSelS = null;
        if (isP2P) {
          sR = doc(db, "users", p.receiverUid); sS = await tx.get(sR);
          sSelR = doc(db, "p2pSellers", p.receiverUid); sSelS = await tx.get(sSelR);
        }

        const txs = Array.isArray(u.transactions) ? u.transactions.slice(0, 39) : [];
        const revMeta = { reviewedBy: auth.currentUser.uid, reviewedByName: prof?.name || "Admin", reviewedAt: serverTimestamp() };

        if (real) {
          const baseAmt = Number(p.amount || 0);
          const commAmt = calcComm(baseAmt);
          const addAmt = Number((baseAmt + commAmt).toFixed(2));
          const newBuyerBal = Number((Number(u.balance || 0) + addAmt).toFixed(2));
          txs.unshift({ title: "Order #" + (p.orderCode || p.orderId) + " (+4% Bonus)", amount: addAmt, type: "credit", status: "Real (Approved)", time: nowT() });
          tx.update(pR, { status: "approved", ...revMeta });
          tx.update(uR, { balance: newBuyerBal, transactions: txs, updatedAt: serverTimestamp() });
          if (bSelS.exists()) tx.update(bSelR, { availableBalance: newBuyerBal, updatedAt: serverTimestamp() });

          if (isP2P && sS && sS.exists()) {
            const su = sS.data(), sTxs = Array.isArray(su.transactions) ? su.transactions.slice(0, 39) : [];
            const newSellerBal = Number(Math.max(0, Number(su.balance || 0) - baseAmt).toFixed(2));
            sTxs.unshift({ title: "P2P Token Sold #" + (p.orderCode || p.orderId), amount: baseAmt, type: "debit", status: "Paid to UPI", time: nowT() });
            tx.update(sR, { balance: newSellerBal, transactions: sTxs, updatedAt: serverTimestamp() });
            if (sSelS && sSelS.exists()) {
              tx.update(sSelR, { availableBalance: newSellerBal, lastMatchedAt: serverTimestamp(), updatedAt: serverTimestamp() });
            }
          }
        } else {
          txs.unshift({ title: "Order #" + (p.orderCode || p.orderId) + " Rejected", amount: 0, type: "debit", status: "Rejected", time: nowT() });
          tx.update(pR, { status: "rejected", ...revMeta });
          tx.update(uR, { transactions: txs, updatedAt: serverTimestamp() });
        }
      });
      toast(real ? "✓ Approved & credited!" : "✕ Rejected.", real ? "" : "error");
      await reloadAdmin();
    } catch (err) { onAdminErr(err); busy(vb, false); }
  });

  $("form-admin-adjust").addEventListener("submit", async (e) => {
    e.preventDefault();
    const uId = $("admin-adj-user").value;
    const ty = $("admin-adj-type").value;
    const am = Number($("admin-adj-amount").value);
    const rs = $("admin-adj-reason").value.trim();
    if (!uId) return toast("Select user.", "error");
    const b = $("btn-admin-adjust");
    busy(b, true, "...");
    try {
      const uR = doc(db, "users", uId);
      await runTransaction(db, async (tx) => {
        const us = await tx.get(uR);
        if (!us.exists()) throw new Error("User nahi mila.");
        const u = us.data();
        const selR = doc(db, "p2pSellers", uId), selS = await tx.get(selR);
        const nx = Number((ty === "credit" ? Number(u.balance || 0) + am : Math.max(0, Number(u.balance || 0) - am)).toFixed(2));
        const txs = Array.isArray(u.transactions) ? u.transactions.slice(0, 39) : [];
        txs.unshift({ title: rs, amount: am, type: ty, status: "Admin Update", time: nowT() });
        tx.update(uR, { balance: nx, transactions: txs, updatedAt: serverTimestamp() });
        if (selS.exists()) tx.update(selR, { availableBalance: nx, updatedAt: serverTimestamp() });
      });
      $("form-admin-adjust").reset();
      toast("Balance updated!");
      await reloadAdmin();
    } catch (err) { onAdminErr(err); } finally { busy(b, false); }
  });

  $("admin-sellers-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-settle-u]");
    if (!b) return;
    $("admin-adj-user").value = b.dataset.settleU;
    $("admin-adj-type").value = "debit";
    $("admin-adj-amount").value = b.dataset.settleAmt;
    $("admin-adj-reason").value = "Admin Payout Settlement";
    $("form-admin-adjust").scrollIntoView({ behavior: "smooth", block: "center" });
    toast("User selected — Admin se payout bhej kar Apply dabayein.");
  });

  $("admin-qr-file").addEventListener("change", async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try { payQr = await compImg(f, 420, 0.7); toast("QR ready! Save dabayein."); }
    catch (_) { toast("QR failed", "error"); }
  });

  $("btn-admin-qr-clear").addEventListener("click", async () => {
    payQr = "";
    localStorage.setItem("hk_pay_qr", "");
    $("admin-qr-file").value = "";
    try { await setDoc(doc(db, "config", "app"), { paymentQrImg: "", updatedAt: serverTimestamp() }, { merge: true }); toast("QR cleared."); }
    catch (_) {}
  });

  $("form-admin-qr").addEventListener("submit", async (e) => {
    e.preventDefault();
    const u = $("admin-upi-id").value.trim();
    if (u) payUpi = u;
    localStorage.setItem("hk_pay_upi", payUpi);
    localStorage.setItem("hk_pay_qr", payQr);
    try {
      await setDoc(doc(db, "config", "app"), { paymentUpi: payUpi, paymentQrImg: payQr, updatedAt: serverTimestamp() }, { merge: true });
      toast("UPI / QR saved!");
    } catch (_) { toast("Saved locally.", "error"); }
  });

  $("form-admin-p2p").addEventListener("submit", async (e) => {
    e.preventDefault();
    const lim = Math.max(100, Number($("admin-big-limit").value || PAY_CONFIG.DEFAULT_BIG_ORDER_LIMIT));
    const st = $("admin-staff-uids").value.split(",").map((x) => x.trim()).filter(Boolean);
    bigOrderLimit = lim;
    staffUids = st;
    localStorage.setItem("hk_big_limit", String(lim));
    try {
      await setDoc(doc(db, "config", "app"), { bigOrderLimit: lim, staffUids: st, updatedAt: serverTimestamp() }, { merge: true });
      toast("Saved! Big Order ≥ ₹" + lim.toLocaleString("en-IN") + " → Admin Wallet.");
      await reloadAdmin();
    } catch (err) { onAdminErr(err); }
  });

  return {
    start,
    stop,
    applyConfig,
    syncInputs,
    getStats,
    getHomeTxItems,
    drawOrders,
    drawBuyStatement,
    drawSellStatement,
    syncMySellerPool,
    updateSellUI,
    loadAdminPendingProofs,
    renderAdminOrdersAndSellers,
    getBigOrderLimit: () => bigOrderLimit
  };
}
