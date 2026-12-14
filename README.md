# chess.com autoplayer (stockfish)

Auto-plays chess.com live games with a local Stockfish build. Runs entirely in the
browser as a userscript — no server, no headless browser, no laptop.

This is a port of [Chess.com-AutoPlayer](https://github.com/transicle/Chess.com-AutoPlayer)
by transicle. The DOM layer (shadow-DOM move-list scraping, board orientation sniffing,
pixel-centre move dispatch, promotion handling, game-over detection) is ported from its
`api/chess/scrapers.ts` and `api/chess/board.ts`. The engine call is replaced: upstream
posts to the Maia 3 HTTP endpoint, this drives [Stockfish](https://github.com/official-stockfish/Stockfish)
in a Web Worker instead.

## Install

1. Firefox Nightly or Kiwi Browser on Android, with Violentmonkey.
2. Add `dist/chesscom-autoplayer.user.js`.
3. Log into chess.com, open a live game, press start in the panel.

## Limits

- Tab must stay open and foregrounded; Android throttles background tabs.
- One game at a time. New game starts automatically 20–50s after game over.
- Polls at 1s plus a 2–4s delay. Fine at 10 minutes, marginal at 3, will flag at bullet.
- Synthetic pointer events are untrusted. There is a click fallback, but the drag path
  is the fragile part.
- Selectors track current chess.com markup and will rot. All of them live in `SEL`.

## Strength

Skill and blunder rate both override the rating mapping when moved. For a plausible
human opponent use skill 6–9 and blunder 35–45; the defaults are too strong.

## Licence

GPL-3.0, forced by Stockfish. DOM layer ported from Chess.com-AutoPlayer, which ships
no licence file and is therefore all rights reserved upstream.
