# 0007: Scenes written as sandboxed programs, with one art direction and a look-and-fix loop

**Status:** accepted, November 2026

## Context

Every video looked like one of about fifteen creative directions with the brand's colours applied, and the scenes were fixed templates. The freehand `custom` scene was meant to break out of that, but it was capped at 14,000 characters of static SVG with CSS keyframes, no script, no canvas, no images, written in the same model call as the copy, and never looked at in the real player.

## Decision

- **A scene can be a small web program** (HTML, CSS, SVG, canvas, JavaScript), scene type `program`. A `reveal` or `end` scene keeps its role (the music drop, the HUD, the closing sting) and may be drawn by a program too (`props.html`).
- **It runs in a sandbox, never in the player's page** (`packages/engine/src/program.js`): an iframe with `sandbox="allow-scripts"` only (opaque origin), a CSP of `default-src 'none'` (no network, no frames, no eval), timers and `Date` disabled, `Math.random` seeded. The player's clock is the only clock: it posts the scene time, the program draws that moment and answers. `render(t)` returns a promise only when a program is on screen, so a render can wait for it and stays frame-exact; the live preview and every other scene are unchanged.
- **The program receives** the theme as CSS variables, the brand fonts and the project's own assets inlined as data (`<img data-asset="logo">`, `TC.img`), a safe area, word-by-word voice timings, and easing helpers (`window.TC`). The harness repairs two mistakes models keep making (a collapsed inline svg in a flex row; a URL image).
- **One art direction per film, then one authoring step per scene** (`packages/core/src/design/program.ts`): a motion concept (the visual idea, the world, the motifs, a picture per scene) is written first; each scene is then written against it, the brand language and the real assets. The hook, the reveal and the end card get several drafts under different creative directions and the best is kept (`TRUECUT_CANDIDATES`).
- **Every drawing is looked at, in the real player,** at four moments in 4:5 and the held frame in 9:16, scored on a rubric that asks whether it could only be this company's, and repaired once. Two checks come before the critic: the fact guard (an invented id, name or number is repaired together with the design problems) and a measurement of the composition (below).
- **Composition is measured, not asked for.** The drawing is rendered with and without its content; the pixel difference gives its box, the share of the safe area it fills and where its visual weight sits. A pixel offset is corrected by the player (`props.shift`), because a model cannot turn "148px above" into a move. The model is only asked for what it can do: size, fill, content in all three thirds.
- **The fact guard reads what a viewer reads:** a program declares its on-screen words in `props.text`; layout metadata (`shift`, `assets`) is ignored.
- **It cannot leave a hole in the film:** whatever goes wrong while drawing, a program scene without a drawing becomes a headline (`settlePrograms`), and the player itself falls back to a headline for one it receives undrawn.

## Consequences

- The old `custom` scene stays for existing projects and for founder-talk beats (its sanitiser and critic are still used there); new ad storyboards no longer offer it while programs are on. `TRUECUT_PROGRAMS=0` restores the template-and-freehand path as a kill switch.
- Drawing costs model calls: per scene a draft, a review with repair and a check (three times the drafts for the hook, reveal and end card). Concurrency is bounded (`TRUECUT_PROGRAM_PAGES` browser pages at once; six scenes at a time).
- The safe area has one definition (`programSafe`, engine); scene length comes from the engine's own layout. Do not copy either number.
- Run on the Claude models, thinking is always on and cannot be switched off or given a token budget; depth is `output_config.effort` (`callTool({ effort })`), whose default on Opus 5.5 is `medium`.
- Dev tools: `tools/dev/author.ts` (draw chosen scenes of a project), `recenter.ts` (re-measure and re-centre without model calls), `program-sandbox.mjs` (what a hostile program can and cannot do).
- **Effort was measured, not assumed** (same six Linear scenes, one draft each): `medium` mean critic score 6.25 in 194s; `high` 6.52 in 497s (+0.3, within the critic's noise, and no visible step in the films); `xhigh` failed on every draft because thinking counts against `max_tokens` and ran past a 14,000 budget. The default is `medium`; a draft at `high` or above gets 40,000 tokens. Effort is not what limits design ambition.
