// ==UserScript==
// @name         chess.com autoplayer (stockfish)
// @namespace    https://github.com/transicle/Chess.com-AutoPlayer
// @version      0.1.1
// @description  Auto-plays chess.com live games with Stockfish. DOM layer ported from Chess.com-AutoPlayer, engine swapped from Maia to Stockfish.
// @match        https://www.chess.com/play/*
// @match        https://www.chess.com/game/*
// @grant        none
// @require      https://cdn.jsdelivr.net/npm/chess.js@0.13.4/chess.js
// @require      https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js
// @run-at       document-idle
// @license      GPL-3.0
// ==/UserScript==

(function () {
  'use strict';

  const SEL = {
    board: 'wc-chess-board',
    ply: '.node.main-line-ply',
    figurine: '[data-figurine]',
    iconSearch: "span[class*='icon-font-chess'], span[class*='piece'], .icon-font-chess, .piece",
    moveListFallback: ['.move-list', '.moves', '.vertical-move-list-component', 'wc-chess-moves', '.moves-history'],
    top: '#board-layout-player-top',
    bottom: '#board-layout-player-bottom',
    rating: '.cc-user-rating-white',
    clock: '.clock-time-monospace',
    gameOver: ['.game-over-modal-container', '.board-modal-container-container', '.board-modal-component'],
    promo: {
      q: ['[data-cy="promotion-piece-q"]', '.promotion-piece.queen', '.promotion-queen'],
      r: ['[data-cy="promotion-piece-r"]', '.promotion-piece.rook', '.promotion-rook'],
      b: ['[data-cy="promotion-piece-b"]', '.promotion-piece.bishop', '.promotion-bishop'],
      n: ['[data-cy="promotion-piece-n"]', '.promotion-piece.knight', '.promotion-knight']
    }
  };

  const GAME_URL = 'https://www.chess.com/play/online/new?action=createLiveChallenge&base=600&timeIncrement=0&rated=rated';
  const FILES = 'abcdefgh';
  const TICK = 1000;
  const REARM_MS = 3500;

  const CFG = {
    skill: 12,
    blunder: 20,
    movetime: 700,
    delayMin: 2000,
    delayMax: 4000,
    fastClock: 20,
    autoNewGame: true,
    enabled: false
  };

  let engine = null, ready = false, busy = false, moving = false;
  let lastPly = -1, lastPlyAt = 0, loopTimer = null, newGamePending = false;
  let pending = null;
  let pendingLines = {};
  let logEl = null;

  function queryShadow(root, selector) {
    let list = Array.from(root.querySelectorAll(selector));
    const all = root.querySelectorAll('*');
    for (const el of all) if (el.shadowRoot) list = list.concat(queryShadow(el.shadowRoot, selector));
    return list;
  }

  function findBoard() {
    return queryShadow(document, SEL.board)[0] || null;
  }

  function boardInfo() {
    const board = findBoard();
    if (!board) return null;
    const rect = board.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;

    let flipped = false;
    try {
      if (board.isFlipped === true || board.flipped === true || board._flipped === true) flipped = true;
      else {
        const o = board.getAttribute('orientation') || board.getAttribute('data-orientation') || board.orientation;
        if (o === 'black' || o === 'b') flipped = true;
      }
      if (!flipped && (document.querySelector('.board-v5.flipped') || (board.classList && board.classList.contains('flipped')))) flipped = true;
      if (!flipped) {
        const coords = board.querySelectorAll('[class*="coord"], [class*="notation"], .coords-rank');
        const mid = rect.top + rect.height / 2;
        for (const el of coords) {
          const t = (el.textContent || '').trim();
          const r = el.getBoundingClientRect();
          if (t === '1' && r.top < mid) { flipped = true; break; }
          if (t === '8' && r.top > mid) { flipped = true; break; }
        }
      }
    } catch (e) {}

    return { board, rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, flipped };
  }

  function toPixel(square, rect, flipped) {
    if (!square || square.length < 2) return null;
    const file = FILES.indexOf(square[0]);
    const rank = Number(square[1]) - 1;
    if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
    const size = rect.width / 8;
    const col = flipped ? 7 - file : file;
    const row = flipped ? rank : 7 - rank;
    return { x: rect.left + col * size + size / 2, y: rect.top + row * size + size / 2 };
  }

  function scrapeMoves() {
    try {
      const nodes = queryShadow(document, SEL.ply);
      const moves = [];
      for (const el of nodes) {
        let piece = '';
        const icon = el.hasAttribute('data-figurine') ? el : el.querySelector(SEL.figurine);
        if (icon) piece = icon.getAttribute('data-figurine') || '';
        if (!piece) {
          const alt = el.querySelector(SEL.iconSearch);
          if (alt) {
            const c = alt.className.toLowerCase();
            if (c.includes('queen')) piece = 'Q';
            else if (c.includes('rook')) piece = 'R';
            else if (c.includes('bishop')) piece = 'B';
            else if (c.includes('knight')) piece = 'N';
            else if (c.includes('king')) piece = 'K';
          }
        }
        let txt = (el.textContent || '').replace(/\s+/g, '');
        if (piece && !txt.startsWith(piece)) txt = piece + txt;
        if (/[a-h1-8O0KQRNBx#+=\-]{2,}/i.test(txt)) moves.push(txt);
      }
      if (moves.length) return moves;
    } catch (e) {}

    for (const sel of SEL.moveListFallback) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const text = el.innerText || el.textContent || '';
      if (!text) continue;
      const tokens = text.replace(/\u200B/g, '').split(/\s+/)
        .filter(t => t && !/^\d+\.$/.test(t))
        .filter(t => !/[s:]/i.test(t) && !/^\d+(\.\d+)?$/.test(t) && /[a-h1-8O0KQRNBx#+=\-]{2,}/i.test(t));
      if (tokens.length) return tokens;
    }
    return [];
  }

  function sanToUci(rawMoves) {
    const out = [];
    const tmp = new Chess();
    for (const m of rawMoves) {
      const r = tmp.move(m);
      if (!r) return null;
      out.push(r.from + r.to + (r.promotion || ''));
    }
    return out;
  }

  function positionFrom(uci) {
    const g = new Chess();
    for (const m of uci) g.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
    return g;
  }

  function playerData() {
    const grab = (sel, attr) => {
      const el = document.querySelector(sel);
      if (!el) return '';
      return attr ? (el.getAttribute(attr) || '') : (el.innerText || '');
    };
    return {
      top: { rating: grab(SEL.top + ' ' + SEL.rating), clock: grab(SEL.top + ' ' + SEL.clock) },
      bottom: { rating: grab(SEL.bottom + ' ' + SEL.rating), clock: grab(SEL.bottom + ' ' + SEL.clock) }
    };
  }

  function clockSeconds(str) {
    const m = (str || '').trim().match(/(\d+):(\d{1,2})/);
    if (!m) return 180;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function gameOver() {
    return SEL.gameOver.some(s => {
      const el = document.querySelector(s);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }

  function startNewGame() {
    location.href = GAME_URL;
  }

  function ev(type, x, y, buttons) {
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0, buttons };
    return {
      pointer: new PointerEvent(type.replace('mouse', 'pointer'), Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 }, init)),
      mouse: new MouseEvent(type, init)
    };
  }

  function fire(el, type, x, y, buttons) {
    const e = ev(type, x, y, buttons);
    el.dispatchEvent(e.pointer);
    el.dispatchEvent(e.mouse);
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  async function moveOnPage(uci) {
    if (!uci || uci.length < 4) return false;
    const info = boardInfo();
    if (!info) return false;
    const a = toPixel(uci.slice(0, 2), info.rect, info.flipped);
    const b = toPixel(uci.slice(2, 4), info.rect, info.flipped);
    if (!a || !b) return false;
    const promo = uci.length > 4 ? uci[4].toLowerCase() : null;

    const before = scrapeMoves().length;
    moving = true;
    try {
      fire(info.board, 'mousedown', a.x, a.y, 1);
      await sleep(50);
      for (let i = 1; i <= 5; i++) {
        fire(info.board, 'mousemove', a.x + ((b.x - a.x) * i) / 5, a.y + ((b.y - a.y) * i) / 5, 1);
        await sleep(20);
      }
      fire(info.board, 'mouseup', b.x, b.y, 0);
      await sleep(60);

      if (promo) { await sleep(200); pickPromotion(promo); }
      await sleep(250);
      if (scrapeMoves().length > before) return true;

      fire(info.board, 'mousedown', a.x, a.y, 1);
      fire(info.board, 'mouseup', a.x, a.y, 0);
      await sleep(120);
      fire(info.board, 'mousedown', b.x, b.y, 1);
      fire(info.board, 'mouseup', b.x, b.y, 0);
      await sleep(250);
      if (promo) { await sleep(200); pickPromotion(promo); }
      return scrapeMoves().length > before;
    } finally {
      moving = false;
    }
  }

  function pickPromotion(piece) {
    for (const sel of SEL.promo[piece] || SEL.promo.q) {
      const el = document.querySelector(sel);
      if (el) { el.click(); return true; }
    }
    const box = document.querySelector('[class*="promotion"], [data-cy*="promotion"]');
    if (!box) return false;
    const kids = box.querySelectorAll('[class*="piece"], img, [data-piece]');
    const idx = ['q', 'r', 'b', 'n'].indexOf(piece);
    const target = kids[idx] || kids[0];
    if (target) { target.click(); return true; }
    return false;
  }

  function bootEngine() {
    if (engine) return;
    if (typeof STOCKFISH !== 'function') { log('engine failed to load'); return; }
    engine = STOCKFISH();
    engine.onmessage = e => handleEngine(String(typeof e === 'string' ? e : (e && e.data) || ''));
    engine.postMessage('uci');
    engine.postMessage('setoption name MultiPV value 3');
    engine.postMessage('isready');
  }

  function handleEngine(line) {
    if (line.includes('readyok')) { ready = true; return; }
    if (!pending) return;
    if (line.startsWith('info') && line.includes(' pv ')) {
      const mp = line.match(/multipv (\d+)/);
      const idx = mp ? +mp[1] : 1;
      const sc = line.match(/score (cp|mate) (-?\d+)/);
      if (sc) pending.lines[idx] = { cp: sc[1] === 'cp' ? +sc[2] : null, mate: sc[1] === 'mate' ? +sc[2] : null, pv: line.split(' pv ')[1].trim() };
    } else if (line.startsWith('bestmove')) {
      const bm = line.split(' ')[1];
      const p = pending;
      pendingLines = p.lines;
      pending = null;
      p.resolve(bm && bm !== '(none)' ? bm : null);
    }
  }

  function think(fen, skill, ms) {
    return new Promise(resolve => {
      if (!engine || !ready) { resolve(null); return; }
      pending = { lines: {}, resolve };
      engine.postMessage('setoption name Skill Level value ' + skill);
      engine.postMessage('position fen ' + fen);
      engine.postMessage('go movetime ' + ms);
    });
  }

  function skillFor(rating) {
    const n = parseInt((rating || '').replace(/\D/g, ''), 10);
    if (!n) return CFG.skill;
    return Math.max(0, Math.min(20, Math.round((n - 600) / 90)));
  }

  function blunderFor(rating) {
    const n = parseInt((rating || '').replace(/\D/g, ''), 10);
    if (!n) return CFG.blunder;
    if (n < 900) return 45;
    if (n < 1300) return 30;
    if (n < 1700) return 18;
    return 8;
  }

  async function tick() {
    if (!CFG.enabled || busy || moving) return;
    if (gameOver()) {
      if (CFG.autoNewGame && !newGamePending) {
        newGamePending = true;
        const wait = 20000 + Math.random() * 30000;
        log('game over, new game in ' + Math.round(wait / 1000) + 's');
        setTimeout(() => { newGamePending = false; startNewGame(); }, wait);
      }
      return;
    }

    const info = boardInfo();
    if (!info) return;

    const raw = scrapeMoves();
    const uci = sanToUci(raw);
    if (!uci) return;

    const isWhite = !info.flipped;
    const ourTurn = isWhite ? uci.length % 2 === 0 : uci.length % 2 === 1;

    if (!ourTurn) { lastPly = -1; return; }
    if (lastPly === uci.length) {
      if (Date.now() - lastPlyAt < REARM_MS) return;
      lastPly = -1;
    }

    lastPly = uci.length;
    lastPlyAt = Date.now();
    busy = true;

    try {
      const pd = playerData();
      const me = info.flipped ? pd.bottom : pd.top;
      const rating = me.rating;
      const clock = clockSeconds(me.clock);
      const skill = skillFor(rating);
      const blunder = blunderFor(rating);
      const pos = positionFrom(uci);

      log('thinking, opponent ' + (rating || '?') + ' skill ' + skill);
      const bm = await think(pos.fen(), skill, CFG.movetime);
      if (!bm) { lastPly = -1; return; }

      let choice = bm;
      if (Math.random() * 100 < blunder) {
        const pool = [2, 3].map(i => (pendingLines[i] || {}).pv).filter(Boolean);
        if (pool.length) {
          const c = pool[Math.floor(Math.random() * pool.length)].split(' ')[0];
          if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(c)) choice = c;
        }
      }

      const check = positionFrom(uci);
      try { check.move({ from: choice.slice(0, 2), to: choice.slice(2, 4), promotion: choice[4] }); }
      catch (e) { choice = bm; }

      let delay = CFG.delayMin + Math.random() * (CFG.delayMax - CFG.delayMin);
      if (clock < CFG.fastClock) delay = 500 + Math.random() * 1000;
      await sleep(delay);

      if (scrapeMoves().length !== raw.length) { lastPly = -1; return; }

      const ok = await moveOnPage(choice);
      log(ok ? 'played ' + choice : 'failed ' + choice);
      if (!ok) lastPly = -1;
    } finally {
      busy = false;
    }
  }

  function log(msg) {
    if (!logEl) return;
    const line = document.createElement('div');
    line.textContent = new Date().toLocaleTimeString() + '  ' + msg;
    logEl.appendChild(line);
    while (logEl.childElementCount > 40) logEl.firstChild.remove();
    logEl.scrollTop = logEl.scrollHeight;
  }

  function buildPanel() {
    const wrap = document.createElement('div');
    wrap.id = 'sf-panel';
    wrap.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;width:232px;font:12px/1.45 system-ui,sans-serif;background:#1b1e22;color:#e8eaed;border:1px solid #33383f;border-radius:10px;padding:10px';
    wrap.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">' +
        '<span style="font-weight:500">stockfish</span><span id="sf-state" style="color:#8a9099">idle</span></div>' +
      '<button id="sf-toggle" style="width:100%;padding:7px;border-radius:7px;border:0;background:#2f6f4f;color:#fff;font:inherit;cursor:pointer">start</button>' +
      '<label style="display:block;margin-top:9px;color:#8a9099">skill <span id="sf-sv"></span></label>' +
      '<input id="sf-skill" type="range" min="0" max="20" value="12" style="width:100%">' +
      '<label style="display:block;color:#8a9099">blunder % <span id="sf-bv"></span></label>' +
      '<input id="sf-blunder" type="range" min="0" max="80" value="20" style="width:100%">' +
      '<div id="sf-log" style="height:96px;overflow:auto;margin-top:8px;font:11px/1.5 ui-monospace,monospace;color:#9aa1ab"></div>';
    document.body.appendChild(wrap);

    logEl = wrap.querySelector('#sf-log');
    const skill = wrap.querySelector('#sf-skill');
    const blunder = wrap.querySelector('#sf-blunder');
    const sv = wrap.querySelector('#sf-sv');
    const bv = wrap.querySelector('#sf-bv');
    const state = wrap.querySelector('#sf-state');
    const toggle = wrap.querySelector('#sf-toggle');

    const sync = () => {
      CFG.skill = +skill.value;
      CFG.blunder = +blunder.value;
      sv.textContent = CFG.skill;
      bv.textContent = CFG.blunder;
    };
    skill.oninput = sync;
    blunder.oninput = sync;
    sync();

    toggle.onclick = () => {
      CFG.enabled = !CFG.enabled;
      toggle.textContent = CFG.enabled ? 'stop' : 'start';
      toggle.style.background = CFG.enabled ? '#7a3232' : '#2f6f4f';
      state.textContent = CFG.enabled ? 'running' : 'idle';
      lastPly = -1;
      if (CFG.enabled) bootEngine();
    };

    document.addEventListener('keydown', e => {
      if (e.key === 'F9') wrap.style.display = wrap.style.display === 'none' ? 'block' : 'none';
    });
  }

  function start() {
    if (loopTimer) return;
    buildPanel();
    loopTimer = setInterval(() => { tick().catch(() => {}); }, TICK);
    log('ready, F9 hides the panel');
  }

  if (document.readyState === 'complete' || document.readyState === 'interactive') start();
  else window.addEventListener('DOMContentLoaded', start);
})();
