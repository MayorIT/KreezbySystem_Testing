/**
 * Customer portal: notification bell (Notifications) in the top bar of every signed-in customer page.
 *  - Desktop: a "Notifications" button in the menu, with the number of unread notifications.
 *  - Phone: the same button in the top bar beside the logo (the menu itself moves to the bottom bar).
 *  - The list shows this customer's own notifications only (order status, payments, receipts,
 *    announcements), from notification-store.js, and updates live without a page refresh.
 *  - Clicking a notification only marks it as read; "Mark all as read" clears the count.
 */
(function () {
    'use strict';

    if (window.KreezbyCustomerBell) return;
    window.KreezbyCustomerBell = true;

    var BELL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 22a2.2 2.2 0 0 0 2.2-2.2H9.8A2.2 2.2 0 0 0 12 22zm7-5.5V11a7 7 0 1 0-14 0v5.5L3 18v1h18v-1l-2-1.5z"/></svg>';
    var instances = [];

    function signedInCustomer() {
        if (!/\/customer\//i.test(location.pathname || '') || /guest/i.test(location.pathname || '')) return false;
        try {
            var s = JSON.parse(localStorage.getItem('kreezby_session') || '{}') || {};
            return String(s.accountType || '') === 'Customer';
        } catch (e) { return false; }
    }

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function when(ts) {
        var d = ts instanceof Date ? ts : new Date(ts);
        if (isNaN(d.getTime())) return '';
        var mins = Math.round((Date.now() - d.getTime()) / 60000);
        if (mins < 1) return 'Just now';
        if (mins < 60) return mins + ' min ago';
        if (mins < 24 * 60) return Math.round(mins / 60) + ' hr ago';
        try { return d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric' }) + ' · ' + d.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' }); }
        catch (e) { return d.toDateString(); }
    }

    function list() {
        var store = window.KreezbyNotifications;
        if (!store || typeof store.getAll !== 'function') return [];
        try { return store.getAll() || []; } catch (e) { return []; }
    }

    function ensureStore(done) {
        if (window.KreezbyNotifications) { done(); return; }
        var existing = document.getElementById('kreezby-notification-store-script');
        if (existing) { existing.addEventListener('load', done, { once: true }); return; }
        var s = document.createElement('script');
        s.id = 'kreezby-notification-store-script';
        s.src = '../js/notification-store.js?v=20261115samekey';
        s.onload = done;
        document.head.appendChild(s);
    }

    function ensureStyle() {
        if (document.getElementById('kz-cbell-style')) return;
        var st = document.createElement('style');
        st.id = 'kz-cbell-style';
        st.textContent = ''
            + '.kz-cbell{position:relative;display:inline-flex;}'
            + '.kz-cbell .nav-btn{position:relative;}'
            + '.kz-cbell__count{position:absolute;top:-4px;right:-4px;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:#d32f2f;color:#fff;font-size:10.5px;font-weight:800;line-height:18px;text-align:center;box-shadow:0 0 0 2px #fff;}'
            + '.kz-cbell__count[hidden]{display:none!important;}'
            + '.kz-cbell__panel{position:absolute;top:calc(100% + 10px);right:0;z-index:5000;width:min(380px,calc(100vw - 24px));max-height:min(480px,calc(100vh - 110px));display:flex;flex-direction:column;background:#fff;border:1px solid #eadfd6;border-radius:16px;box-shadow:0 18px 44px rgba(62,39,35,.22);overflow:hidden;opacity:0;visibility:hidden;transform:translateY(-6px);transition:opacity .16s ease,transform .16s ease,visibility .16s;text-align:left;}'
            + '.kz-cbell.is-open .kz-cbell__panel{opacity:1;visibility:visible;transform:none;}'
            + '.kz-cbell__head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 16px;border-bottom:1px solid #f1e8e1;background:#fffaf4;}'
            + '.kz-cbell__head h3{margin:0;font-size:15px;font-weight:800;color:#3e2723;}'
            + '.kz-cbell__head h3 small{margin-left:6px;font-size:12px;font-weight:700;color:#8d6e63;}'
            + '.kz-cbell__all{border:0;background:none;padding:4px 6px;border-radius:8px;font:inherit;font-size:12.5px;font-weight:700;color:#5d4037;cursor:pointer;}'
            + '.kz-cbell__all:hover{background:#f5ede6;}'
            + '.kz-cbell__all[disabled]{opacity:.45;cursor:default;background:none;}'
            + '.kz-cbell__list{overflow:auto;flex:1 1 auto;}'
            + '.kz-cbell__item{display:grid;grid-template-columns:10px minmax(0,1fr);gap:10px;width:100%;padding:12px 16px;border:0;border-bottom:1px solid #f5eee8;background:#fff;font:inherit;text-align:left;cursor:pointer;color:#3e2723;}'
            + '.kz-cbell__item:hover{background:#fffaf4;}'
            + '.kz-cbell__dot{width:8px;height:8px;margin-top:6px;border-radius:50%;background:#d32f2f;}'
            + '.kz-cbell__item.is-read .kz-cbell__dot{background:transparent;}'
            + '.kz-cbell__item.is-read{color:#6d5a52;}'
            + '.kz-cbell__title{display:flex;justify-content:space-between;gap:10px;font-size:13.5px;font-weight:700;line-height:1.35;}'
            + '.kz-cbell__item.is-read .kz-cbell__title{font-weight:600;}'
            + '.kz-cbell__time{flex:0 0 auto;font-size:11.5px;font-weight:600;color:#9b8c84;white-space:nowrap;}'
            + '.kz-cbell__desc{margin-top:3px;font-size:12.5px;line-height:1.45;color:#7a6a62;overflow-wrap:anywhere;}'
            + '.kz-cbell__empty{padding:34px 20px;text-align:center;color:#8d817a;font-size:13px;}'
            + '.kz-cbell__empty b{display:block;margin-bottom:4px;font-size:14px;color:#5d4037;}'
            // Phone: the button sits in the top bar beside the logo; the list opens as a full-width sheet.
            + '.kz-cbell--phone{display:none;}'
            + '@media (max-width:900px){'
            + '.kz-cbell--desk{display:none!important;}'
            + '.kz-cbell--phone{display:inline-flex;}'
            + '.kz-cbell--phone{flex:0 0 auto;}'
            + '.kz-cbell__phone-btn{position:relative;display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;height:44px;min-width:58px;padding:0 6px;border:1px solid rgba(255,255,255,.3);border-radius:14px;background:rgba(255,255,255,.12);color:#fff8ee;font:inherit;font-size:9.5px;font-weight:700;line-height:1;white-space:nowrap;cursor:pointer;}'
            + '.kz-cbell__phone-btn svg{width:18px;height:18px;fill:currentColor;}'
            + '.kz-cbell--phone .kz-cbell__count{top:-6px;right:-6px;box-shadow:0 0 0 2px #5d4037;}'
            + '.site-header > .kz-cbell--phone{margin-left:8px;}'
            + '.kz-cbell--phone .kz-cbell__panel{position:fixed;top:62px;left:10px;right:10px;width:auto;max-height:calc(100vh - 140px);}'
            + '}';
        (document.head || document.documentElement).appendChild(st);
    }

    function build(kind) {
        var root = document.createElement('div');
        root.className = 'kz-cbell kz-cbell--' + kind;
        var btn = kind === 'desk'
            ? '<button type="button" class="nav-btn kz-cbell__btn" data-nav="notifications" aria-haspopup="dialog" aria-expanded="false">'
                + '<span class="nav-btn__icon" aria-hidden="true">' + BELL + '</span><span class="nav-btn__label">Notifications</span>'
                + '<span class="kz-cbell__count" hidden>0</span></button>'
            : '<button type="button" class="kz-cbell__phone-btn kz-cbell__btn" aria-haspopup="dialog" aria-expanded="false">' + BELL
                + '<span>Notifications</span><span class="kz-cbell__count" hidden>0</span></button>';
        root.innerHTML = btn
            + '<div class="kz-cbell__panel" role="dialog" aria-label="Notifications">'
            + '<div class="kz-cbell__head"><h3>Notifications<small></small></h3><button type="button" class="kz-cbell__all">Mark all as read</button></div>'
            + '<div class="kz-cbell__list"></div></div>';
        var inst = { root: root, btn: root.querySelector('.kz-cbell__btn') };
        inst.btn.addEventListener('click', function (e) {
            e.stopPropagation();
            var open = !root.classList.contains('is-open');
            closeAll();
            if (open) { root.classList.add('is-open'); inst.btn.setAttribute('aria-expanded', 'true'); paint(inst); }
        });
        root.querySelector('.kz-cbell__all').addEventListener('click', function (e) {
            e.stopPropagation();
            if (window.KreezbyNotifications && window.KreezbyNotifications.markAllRead) window.KreezbyNotifications.markAllRead();
            paintAll();
        });
        root.querySelector('.kz-cbell__list').addEventListener('click', function (e) {
            var item = e.target.closest ? e.target.closest('.kz-cbell__item') : null;
            if (!item) return;
            e.stopPropagation();
            // Only marks it as read: no other page opens and the page does not reload.
            if (window.KreezbyNotifications && window.KreezbyNotifications.markRead) window.KreezbyNotifications.markRead(item.getAttribute('data-id'));
            paintAll();
        });
        root.querySelector('.kz-cbell__panel').addEventListener('click', function (e) { e.stopPropagation(); });
        instances.push(inst);
        return root;
    }

    function paint(inst) {
        var items = list();
        var unread = items.filter(function (n) { return !n.read; }).length;
        var count = inst.root.querySelector('.kz-cbell__count');
        count.hidden = unread <= 0;
        count.textContent = unread > 99 ? '99+' : String(unread);
        inst.btn.setAttribute('aria-label', 'Notifications' + (unread ? ', ' + unread + ' unread' : ''));
        inst.root.querySelector('.kz-cbell__head small').textContent = unread ? unread + ' new' : '';
        inst.root.querySelector('.kz-cbell__all').disabled = !unread;
        if (!inst.root.classList.contains('is-open')) return;
        var box = inst.root.querySelector('.kz-cbell__list');
        box.innerHTML = items.length
            ? items.slice(0, 60).map(function (n) {
                return '<button type="button" class="kz-cbell__item' + (n.read ? ' is-read' : '') + '" data-id="' + esc(n.id) + '">'
                    + '<span class="kz-cbell__dot" aria-hidden="true"></span><span>'
                    + '<span class="kz-cbell__title"><span>' + esc(n.title || 'Notification') + '</span><span class="kz-cbell__time">' + esc(when(n.timestamp)) + '</span></span>'
                    + (n.description ? '<span class="kz-cbell__desc">' + esc(n.description) + '</span>' : '')
                    + '</span></button>';
            }).join('')
            : '<div class="kz-cbell__empty"><b>You are all caught up</b>Updates about your orders and payments will show here.</div>';
    }
    function paintAll() { instances.forEach(paint); }
    function closeAll() {
        instances.forEach(function (inst) { inst.root.classList.remove('is-open'); inst.btn.setAttribute('aria-expanded', 'false'); });
    }

    function mount() {
        if (!signedInCustomer() || document.querySelector('.kz-cbell')) return;
        var header = document.querySelector('header.site-header');
        var nav = header && header.querySelector('.nav-actions');
        if (!header || !nav) return;
        ensureStyle();
        var desk = build('desk');
        var before = nav.querySelector('.profile-trigger-btn') || nav.querySelector('.cart-toggle-btn') || nav.querySelector('.user-dropdown-wrapper');
        if (before) nav.insertBefore(desk, before); else nav.appendChild(desk);
        var phone = build('phone');
        if (nav.nextSibling) header.insertBefore(phone, nav.nextSibling); else header.appendChild(phone);
        paintAll();
        document.addEventListener('click', closeAll);
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeAll(); });
        if (window.KreezbyNotifications && window.KreezbyNotifications.subscribe) window.KreezbyNotifications.subscribe(paintAll);
        document.addEventListener('kreezby:notification-change', paintAll);
        document.addEventListener('kreezby:remote-state', paintAll);
        window.addEventListener('storage', function (e) { if (!e.key || e.key === 'kreezbyNotifications') paintAll(); });
        // Relative times ("5 min ago") stay current.
        setInterval(paintAll, 60000);
    }

    function boot() { ensureStore(mount); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
