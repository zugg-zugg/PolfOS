// Backshot Billiards: the rules, written once. The table's Rules button and the
// tournament bracket page both show this panel, so the two never disagree.
// The numbers come from the server (`src/casino/backshot-rules.ts` and the
// tournament settings), so the text always matches what the game enforces.

import { h } from "./lib.js";

const POCKET_NAMES = ["top left corner", "top side", "top right corner", "bottom left corner", "bottom side", "bottom right corner"];
export const pocketName = (i) => POCKET_NAMES[i] ?? "a pocket";

/** "45 seconds", "3 minutes". */
function span(seconds) {
  if (seconds % 60 === 0) {
    const m = seconds / 60;
    return `${m} minute${m === 1 ? "" : "s"}`;
  }
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** "70 / 30" from basis points. */
const shares = (bp) => bp.map((b) => `${b / 100}`).join(" / ");

/** "5 to 8 players", "17 or more players". */
function players(split) {
  if (split.maxPlayers == null) return `${split.minPlayers} or more players`;
  return `${split.minPlayers} to ${split.maxPlayers} players`;
}

/**
 * The rules panel. `opts.shotClockSeconds`, `opts.forfeitSeconds`,
 * `opts.openTableMinutes` and `opts.xpBp` come from the table's info. Pass `opts.prizeSplits` (a list of
 * `{ minPlayers, maxPlayers, sharesBp }`) on the bracket page to add how the
 * prize pool is shared. Uses the casino's `.help` styles.
 */
export function rulesPanel({ shotClockSeconds, forfeitSeconds, openTableMinutes, xpBp, prizeSplits = null, showUpMinutes = 10 }) {
  return h("div", { class: "help backshot-rules" },
    h("h3", {}, "Backshot Billiards: 8-ball"),
    h("p", {}, "Two players, one table. Pot all of your balls, then pot the 8 to win the rack. Solids are 1 to 7 and stripes are 9 to 15."),

    h("h3", {}, "How to shoot"),
    h("ul", {},
      h("li", {}, "Move the mouse to aim. The cue follows it, and the dotted line shows where the cue ball goes."),
      h("li", {}, "Press and hold the mouse button, then drag straight back. The further you pull, the harder the shot. The meter beside the table shows the power."),
      h("li", {}, "Let go to shoot. To call a shot off, let go without pulling, press Esc or right-click."),
      h("li", {}, "Click the white ball on the left to add spin. Double-click it to take the spin off."),
      h("li", {}, "On a touch screen, tap to aim, then drag back and let go."),
      h("li", {}, "Keys: the arrows fine-tune the aim (hold Shift for finer), Up and Down set the power, and Space shoots."),
    ),

    h("h3", {}, "The break"),
    h("ul", {},
      h("li", {}, "The breaker puts the cue ball anywhere behind the line, then breaks."),
      h("li", {}, "If the breaker pots a ball and doesn't foul, they shoot again."),
      h("li", {}, "The table stays open after the break. Nobody has a group yet."),
      h("li", {}, "If the 8 drops on the break, the balls are racked again and the same player breaks."),
    ),

    h("h3", {}, "Your group"),
    h("ul", {},
      h("li", {}, "While the table is open, you can hit any ball first except the 8."),
      h("li", {}, "The first ball you pot on a legal shot makes that group yours. Your opponent gets the other group."),
      h("li", {}, "After that, you must hit one of your own balls first."),
      h("li", {}, "Pot one of your balls and you shoot again. Otherwise it's your opponent's turn."),
    ),

    h("h3", {}, "Fouls"),
    h("p", {}, "After any foul, your opponent gets ball in hand: they can put the cue ball anywhere on the table. It's a foul if you:"),
    h("ul", {},
      h("li", {}, "pot the cue ball (a scratch),"),
      h("li", {}, "miss every ball,"),
      h("li", {}, "hit the wrong ball first,"),
      h("li", {}, "don't pot a ball and no ball touches a cushion after the hit, or"),
      h("li", {}, `run out of time. You have ${span(shotClockSeconds)} for each shot.`),
    ),

    h("h3", {}, "The 8"),
    h("ul", {},
      h("li", {}, "Once all of your balls are down, you shoot at the 8. Pick a pocket before you shoot."),
      h("li", {}, "Pot the 8 in that pocket without a foul and you win the rack."),
      h("li", {}, "You lose the rack if you pot the 8 before your balls are down, in a pocket you didn't pick, or on a shot with a foul (including a scratch)."),
    ),

    h("h3", {}, "Wagers"),
    h("ul", {},
      h("li", {}, "Winner takes all: both players put up the same chips, and the winner gets them all."),
      h("li", {}, "Per ball: your opponent pays you the ball price for each of your balls you pot on your own shot. A ball of yours that your opponent knocks in doesn't count. Winning the rack earns one more ball price."),
      h("li", {}, "Your chips are held when the match starts, so nobody can walk away owing. The house takes nothing."),
      h("li", {}, "VIP and punch card bonuses don't apply to Backshot Billiards."),
      xpBp > 0
        ? h("li", {}, `A chip match that ends with a winner earns both players XP: ${xpBp / 100} % of the chips they put up. Friendly 0-chip matches and draws earn none.`)
        : null,
      h("li", {}, `If nobody joins your table within ${span(openTableMinutes * 60)}, it closes and your chips come back.`),
    ),

    h("h3", {}, "Rating and stats"),
    h("ul", {},
      h("li", {}, "Everyone starts with a rating of 1000. Win a match and you take rating points from your opponent. Beat a stronger player and you take more."),
      h("li", {}, "Your stats count match wins, losses and draws, every early 8 you sink, tournament wins and losses, and the chips you've won in tournament prizes."),
      h("li", {}, "A draw is a match that ends with no winner, such as both players leaving or an admin calling it off."),
      h("li", {}, "Your rating and stats stay with you for good. A season reset doesn't touch them. They're just for bragging rights."),
    ),

    h("h3", {}, "Leaving the table"),
    h("p", {}, `If you're away from the table for ${span(forfeitSeconds)}, you forfeit the match.`),

    prizeSplits
      ? [
          h("h3", {}, "Tournaments"),
          h("ul", {},
            h("li", {}, "Admins set tournaments up. Sign up before it starts. You can withdraw until then."),
            h("li", {}, "Single elimination, and every match is one rack."),
            h("li", {}, "The bracket is a random draw from the tournament's seed. Check it in Provably Fair. When the players don't fill the bracket, the first seeds drawn get a bye."),
            h("li", {}, `When your match is ready, you have ${showUpMinutes} minutes to come to the table. If only one player comes, they go through. If nobody comes, the higher seed goes through.`),
            h("li", {}, "The two semi-final losers play off for 3rd place."),
            h("li", {}, "Until you're out, you can't play at casual tables."),
            h("li", {}, "If a tournament is called off, or the season ends first, every entry fee goes back."),
          ),
          h("h3", {}, "Tournament prizes"),
          h("p", {}, "Either the house pays the prize pool, or the pool is every player's entry fee. The house takes nothing. Unless the admin set a different split, the pool is shared like this:"),
          h("ul", {},
            prizeSplits.map((s) =>
              h("li", {}, `${players(s)}: ${s.sharesBp.length === 1 ? "winner takes all" : `${shares(s.sharesBp)} %`}`),
            ),
          ),
          h("p", {}, "Each tournament's page shows the split it uses. A prize for a place nobody finished in goes to the winner."),
        ]
      : null,
  );
}
