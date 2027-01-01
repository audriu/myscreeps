```
    _             _      _           _                                                    _       _       
   / \  _   _  __| |_ __(_)_   _ ___( )  ___  ___ _ __ ___  ___ _ __  ___   ___  ___ _ __(_)_ __ | |_ ___ 
  / _ \| | | |/ _` | '__| | | | / __|/  / __|/ __| '__/ _ \/ _ \ '_ \/ __| / __|/ __| '__| | '_ \| __/ __|
 / ___ \ |_| | (_| | |  | | |_| \__ \   \__ \ (__| | |  __/  __/ |_) \__ \ \__ \ (__| |  | | |_) | |_\__ \
/_/   \_\__,_|\__,_|_|  |_|\__,_|___/   |___/\___|_|  \___|\___| .__/|___/ |___/\___|_|  |_| .__/ \__|___/
                                                               |_|                         |_|            
```

Personal [Screeps](https://screeps.com/) colony scripts. Played on shard1
(home room W49N25); shard0 was abandoned on 2026-11-02.

## Layout

```
default/      # the colony AI (upload as branch "default"), see default/README.md
tools/sim/    # offline simulator that runs the script against real room snapshots
tools/mem.js  # prints a path of the live Memory (token in ~/.screeps_token or SCREEPS_TOKEN)
bookmarks     # links
```

## War

Attacking another room is driven from the in-game console through
`Memory.war`: squads, final sweep, low-energy muster, CLAIM teams on the
enemy controller. Commands, the stop table and settings are in
[default/README.md#war](default/README.md#war).

Boosted soldiers: the hub's labs keep ATTACK, HEAL, TOUGH and RANGED_ATTACK
boosts loaded at all times. With `boost` on, a fresh soldier takes what the
labs of the room it was spawned in hold for its parts, then goes to the rally
point (with `gather`) or the target; a room whose labs hold nothing for it
(every room but the hub) sends it on unboosted. While `boost` is on the hub
keeps three chemists to refill the labs, and soldiers waiting for a refill
stand clear of the labs. Step by step in
[default/README.md#boosted-soldiers-memorywarboost](default/README.md#boosted-soldiers-memorywarboost).

When the target goes into safe mode the squad pulls back to the rally point
and holds there (`Memory.war.hold`), also after safe mode ends, until you
delete `Memory.war.hold` or change the target.

```js
// Boost in the hub, gather on the highway outside its only exit, then attack together
Memory.war = { boost: true, muster: true, gather: true, rally: 'W46N30', target: 'E11N36' }
delete Memory.war.boost                                                  // no more boosting, and after the war
Memory.war.go = true                                                     // march now without waiting for the wave
delete Memory.war.hold                                                   // attack again after the target's safe mode
```

## Colonizing

New rooms are claimed automatically once the gates pass (free GCL slot, every
room RCL3+, an RCL5 funder; our own reserved remotes are candidates too), or
from the console:

```js
Memory.empire.claim = { target: 'W48N25', from: 'W49N25', t: Game.time }
Memory.empire.claimNext = 'W42N29'   // GCL full: claim this room the moment the next level frees a slot
```

Gates, forcing, stopping and progress checks are in
[default/README.md#colonizing](default/README.md#colonizing).

## Upgrade focus

```js
Memory.empire.focus = 'W46N29'
```

pushes that room to RCL 8: every other room with a terminal cuts its own
upgrading to a minimum and sends its spare energy there, and the room keeps
up to 174 boosted WORK parts on its controller, fed by boosted haulers. It
ends by itself at RCL 8; `delete Memory.empire.focus` stops it. Details in
[default/README.md#upgrade-focus](default/README.md#upgrade-focus).

## Remote mining

Sources in the unowned rooms next to ours, and up to two rooms further out behind a
highway or another room our creeps may cross, are mined automatically (miners,
haulers, reservers, guards against invaders), up to nine rooms for each home as
long as its spawns have the time. The haulers build and mend a road to every
source. What is mined, how to drop a
room and the settings are in
[default/README.md#remote-mining](default/README.md#remote-mining).

## Minerals, labs, factory

One room is the hub (`Memory.empire.hub`): terminals send minerals and
compounds there, its labs make the upgrade boost and, with
`Memory.war.boost = true`, hold war boosts for soldiers; at RCL7 its factory
opens batteries. The twelve rooms that upgrade most are lab rooms
(`Memory.empire.labRooms`): up to ten labs each, reagents by terminal, GH2O for
their own upgraders (+80% progress for the same energy) and for the other
rooms, which have one lab each to put it on. Porters empty what other players left behind: in our rooms,
and in rooms nobody holds within 5 rooms (salvage). Details in
[default/README.md#minerals-labs-and-the-factory](default/README.md#minerals-labs-and-the-factory).

An armory moves all of the hub's labs to one spot (by the way in, so the
soldiers of other rooms are boosted there) and has them make war boosts until
it is deleted. In war the eight outer labs hold the boosts (MOVE, ATTACK and
TOUGH twice), the two in the middle stay empty; see [default/README.md#armory](default/README.md#armory):

```js
Memory.rooms.W46N29.armory = { x: 25, y: 10 }
delete Memory.rooms.W46N29.armory
```

## Power

Automatic at RCL 8: observers watch the highways, teams of an attacker and a
healer break power banks and haulers bring the power home, where the market
sells it (since 2027-01-01 none is burnt: `power.processAbove`), and each
Global Power Level reached goes into the operator `operator1`, which works in
the hub. What it costs, the console switches and the settings are in
[default/README.md#power](default/README.md#power).

```js
Memory.empire.noBanks = true    // no new bank teams
```

## Market

Automatic: base minerals and first-tier boosts beyond 60,000 of each are
sold (what the upgrade boost is made of is kept: 600,000 of H, 100,000 of O
and L) and all power, never below 85% of the week's usual price, and minerals
that sell well are mined for sale. Your credit balance at the first run (less
50,000 for order fees) is never touched. Growth turns pixels and credits into
upgrading: the six base minerals of the upgrade boost are bought while they
are short, the one that runs out first before the others; below 3M credits
energy is sold for them, and with 20M more than they will still cost energy
is bought. Anything else is bought from a list with price caps.
Details: [default/README.md#market](default/README.md#market).

```js
Memory.empire.market.buy = { energy: { price: 12 } }   // buy energy at 12 Cr a unit at most
Memory.empire.market.keep = 100000                     // credits the script never goes below
Memory.empire.market.sell = false                      // stop selling
```

## Upgrading faster

Every room burns all the energy it gets, so the boost is what speeds the
controllers up (GH2O: +80%), and minerals are what limits the boost. Labs,
minerals and boosting run by themselves, and half of a boost comes back: an
upgrader ends its life at a lab that takes the boost off, and the next one
takes it on. What is left is to check that the upgraders are boosted and that
there are credits. Step by step, and what does not help, in
[default/README.md#upgrading-faster-step-by-step](default/README.md#upgrading-faster-step-by-step).

```js
_.filter(Game.creeps, c => c.memory.role === 'upgrader').map(c => c.name + ' ' + c.body.filter(p => p.boost).length + '/' + c.getActiveBodyparts(WORK))   // boosted WORK parts per upgrader
Game.market.credits - Memory.empire.market.keep - 50000                  // credits the script may spend on buying
Memory.empire.market.buy                                                 // your own list, which comes before the script's
Memory.war                                                               // after a war: `cheap` and `muster` off (cheap empties the terminals)
```

## The cycling room and colonies on another shard

Both are in the script and off: a room that is filled at RCL 8, given up,
claimed again and pushed back up by a boosted crew
(`Memory.empire.praise = { room: 'W47N24' }`), and rooms on another shard
founded through a portal, for which rooms here are given up
(`Memory.empire.colony`). What they are worth and the full examples:
[default/README.md#the-cycling-room](default/README.md#the-cycling-room),
[default/README.md#colonies-on-another-shard](default/README.md#colonies-on-another-shard).

## Deploy

Pushing to `main` deploys: the Screeps GitHub integration
(https://screeps.com/a/#!/account/github) syncs the `default` folder of this
repository into the `default` code branch. Only `*.js` files are uploaded.

## Test before uploading

```
node tools/sim/fetch.js <username> shard1 --neighbours
node tools/sim/run.js default W49N25 2000
node tools/sim/run.js default W46N28,W45N28 4000 --quiet    # a home room and the neighbour it mines
```
