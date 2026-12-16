import { communityContentLogo } from './role-art.mjs';

export function renderResources(root) {
  root.innerHTML = `
    <header class="page-intro">
      <p class="eyebrow">Field guide</p>
      <h1>Resources</h1>
      <p>Set up your first game, find a script, and explore the original Blood on the Clocktower resources.</p>
    </header>
    <div class="grid">
      <section class="panel" aria-labelledby="first-game">
        <h2 id="first-game">Run your first game</h2>
        <ol class="resource-list">
          <li><strong>Open a room.</strong> The Storyteller uses <a href="/host">Host a room</a> and shares the invite link or room code. Players open the invite or use <a href="/join">Join a room</a>.</li>
          <li><strong>Choose a script.</strong> Pick a preset or import a JSON script in the room. Visit <a href="/scripts">Scripts</a> to see what comes with this installation.</li>
          <li><strong>Seat everyone and assign roles.</strong> Arrange players in clockwise order. Assign roles by hand or choose a bag and deal it. Each player sees the role shown to them.</li>
          <li><strong>Run night and day.</strong> Follow the Grimoire’s night order and send private information. Give players time to talk, then recall them to Town Square and open nominations. Start voting after the nominee’s defence.</li>
          <li><strong>Review the game.</strong> The Storyteller selects <strong>End game</strong> to declare a winner or end without a result. Select <strong>Reveal roles</strong> to show the town who played each character and which reminders were placed.</li>
        </ol>
      </section>
      <section class="panel" aria-labelledby="original-game">
        <h2 id="original-game">From The Pandemonium Institute</h2>
        <ul class="resource-list">
          <li><a href="https://www.youtube.com/watch?v=l8vbPIf4VJY">Official app tutorial</a> — See edition selection, character bags, the night phase, and nominations.</li>
          <li><a href="https://boardgamegeek.com/filepage/253824/blood-on-the-clocktower-rulebook-v1">Core rulebook</a></li>
          <li><a href="https://boardgamegeek.com/filepage/253825/blood-on-the-clocktower-trouble-brewing-almanac-v1">Trouble Brewing almanac</a></li>
          <li><a href="https://boardgamegeek.com/filepage/253826/blood-on-the-clocktower-bad-moon-rising-almanac-v1">Bad Moon Rising almanac</a></li>
          <li><a href="https://boardgamegeek.com/filepage/253827/blood-on-the-clocktower-sects-and-violets-almanac">Sects &amp; Violets almanac</a></li>
          <li><a href="https://wiki.bloodontheclocktower.com/Main_Page">Game wiki</a> — Rules, characters, and Storyteller references.</li>
          <li><a href="https://wiki.bloodontheclocktower.com/Travellers">Travellers</a> — Character abilities and the editions they belong to.</li>
          <li><a href="https://wiki.bloodontheclocktower.com/Fiddler">Fiddler</a> and <a href="https://wiki.bloodontheclocktower.com/Lil%27_Monsta">Lil’ Monsta</a> — Rules for the two Choose Player abilities.</li>
          <li><a href="https://script.bloodontheclocktower.com/">Script Tool</a> — Build a character list and export JSON.</li>
          <li><a href="https://release.botc.app/">Desktop app and toolmaker documentation</a> — Official releases, script metadata, and resources.</li>
          <li><a href="https://github.com/ThePandemoniumInstitute/botc-release/issues">Official app issue tracker</a> — Bug reports and feature requests for the hosted app.</li>
        </ul>
      </section>
      <section class="panel" aria-labelledby="about">
        <h2 id="about">About this installation</h2>
        <img src="${communityContentLogo}" alt="Community Created Content" width="240" height="90">
        <p>This independent self-hosted game room uses guest names and invitation codes. Your group plays on this server with a Storyteller who adjudicates abilities and interactions.</p>
        <p>Blood on the Clocktower is a game by Steven Medway, published by The Pandemonium Institute. Character artwork and the catalogue for script imports come from the publisher’s <a href="https://release.botc.app/resources/">official toolmaker resources</a>. The publisher's <a href="https://bloodontheclocktower.com/pages/community-created-content-policy">Community Created Content Policy</a> covers use of its materials.</p>
        <p>Browse the installed community scripts on the <a href="/scripts">Scripts</a> page. Choose one from <strong>Installed preset</strong> in the Grimoire. <a href="https://www.botcscripts.com/script/2/1.0.0">Deadly Penance Day</a> by Ben Burns features Lil’ Monsta as its sole Demon.</p>
      </section>
    </div>`;
}
