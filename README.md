# LittleWarGame custom AIs

Community AIs for [LittleWarGame](https://littlewargame.com). Every AI listed in `manifest.json` can be picked for a computer player in the game lobby, and map makers can pin one to a computer slot in their map.

The game always loads the latest commit on `main`, so a merged change is live for everyone straight away.

| AI | By |
| --- | --- |
| Beginner Bot | DeathStroke |
| Malfizars AI | BrutalityWarlord (Malfizar) |
| Hurricane AI | Mr MeowMeow |
| Death AI | DeathStroke |
| Campaign AI | tommy-couzens |
| Ranger Bot | RTSBotDev |
| Slammer Bot | Aicy |
| Death V2 | DeathStroke |
| Venibot | veni |

## Campaign AI

`CampaignAI.js` is for map makers who want a StarCraft-style campaign base. It doesn't attack and doesn't expand. It keeps the base the way the map placed it:

- **Rebuilds** a lost building on the same spot, using its nearest worker.
- **Retrains** a lost unit, and walks the new one back to where the old one stood.
- **Defends**: its units fight anything that comes into the base, then go back to their spots. When something shoots the base from out of sight, it heads out in the direction the shots came from, like a player hearing "Our base is under attack".
- **Lets triggers take units.** A unit a trigger orders away (`attackMoveTo`) is let go and replaced straight away, so a repeating trigger over the garrison sends attack waves that refill themselves. Units a trigger spawns are left alone.
- **Pays its way.** Everything costs gold as usual, so give it workers and a goldmine, or a `giveGold` trigger.

To use it, open the map editor's Settings, Player Settings, make a slot a computer and choose `Campaign AI` in the AI column. There's nothing else to set up. For several bases, give each one its own computer player on the same team.

[`examples/CampaignAI-demo.json`](examples/CampaignAI-demo.json) is a map to try it on. See [examples/README.md](examples/README.md).

## Writing an AI

An AI is a plain JavaScript file whose body runs about once a second with a `scope` object, documented in the [AI API docs](https://littlewargame.com/play/AI_docs.html). To try one, start a singleplayer game, click Options, Load Custom AI, and pick it for a CPU player.

To publish it, add the file and a line in `manifest.json` (`name`, `src`, `creator`, `"version": 1`) and open a pull request. Add `"ranked": false` to keep it out of ranked, where it would otherwise be offered as a CPU opponent.

Two more fields are optional. Both show where the game lists the CPUs for a new player to pick from:

- `"quip"`: a line the CPU says when it is picked, such as `"Blink and you miss me. Whoosh!"`. Keep it to one line of 80 characters or fewer, as the game cuts a longer one.
- `"portrait"`: the unit the CPU is shown as. One of `archer`, `gyrocopter`, `knight`, `mage`, `rifleman`, `skeleton`, `soldier`, `werewolf`, `wolf` or `worker`. Without one, or with any other name, it is shown as a skeleton.

### Versions

`"version"` is a whole number. LittleWarGame is adding leaderboards for Beat-the-CPU challenges, such as a "Beat Venibot" map, and will keep one per CPU version, so a new version starts a fresh leaderboard. Raise your AI's version whenever you change its file, even for comments or tidying, so old results aren't mixed with new ones. Never lower it. Leave it alone when only another AI changes. An entry without a version counts as 1.

`node scripts/check-ai-versions.js` lists every AI whose file changed since `origin/main` without its version going up, any whose version went down, and any entry whose version isn't a whole number. Run it before opening a pull request.

### The same choices on every computer

Every player's computer runs the AI, and a ranked win against one is checked by the server running the game again, so the AI must choose exactly the same on every computer. Use `scope.getRandomNumber`, never `Math.random` or the clock.

Browsers also give `Math.sin`, `cos`, `tan`, `atan2`, `exp`, `log` and `pow` slightly different last digits. Don't compare two results of these that could be nearly equal, such as two distances worked out with them, without rounding them first: `Math.round(d * 1e4) / 1e4`. Plain `+ - * /` and `Math.sqrt` are the same everywhere, so `Math.sqrt(dx * dx + dy * dy)` is a safe distance. The game rounds every move target to 5 decimal places, so a target worked out with trig is already fine.

If you use Claude Code, the skills in `.claude/skills/` cover [writing an AI](.claude/skills/writing-custom-ais/SKILL.md) and [building a map](.claude/skills/building-maps/SKILL.md).
