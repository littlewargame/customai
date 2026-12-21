var me = scope.getMyPlayerNumber();
var team = scope.getMyTeamNumber();
var gold = scope.getGold();
var time = Math.round(scope.getCurrentGameTimeInSec());
const myTeam = scope.getMyTeamNumber();
var eteams = [];
var mteams = [];

var supply = scope.getCurrentSupply();
var maxSupply = scope.getMaxSupply();
var supplyDiff = maxSupply - supply;
var allPlayers = scope.getArrayOfPlayerNumbers();
for(var k = 0; k < allPlayers.length; ++k){
    if(scope.getTeamNumber(allPlayers[k]) === myTeam){
        mteams.push(allPlayers[k]); // Adds teammates numbers to mteam(my team)
    }else if(scope.getTeamNumber(allPlayers[k]) !== myTeam){
        eteams.push(allPlayers[k]); // Adds enemy numbers to eteam
    }
}
var randomc = scope.getRandomNumber(-6,5);
var randomNumber = 12;
var randomUnit = scope.getRandomNumber(1, 3);
if(time > 300){
    randomNumber = 15;
}
var saving = 0;
var workers = scope.getUnits({type: "Worker", player: me});
var idleWorkers = scope.getUnits({type: "Worker", player: me, order: "Stop"});
var miningWorkers = scope.getUnits({type: "Worker", player: me, order: "Mine"});
var soldiers = scope.getUnits({type: "Soldier", player: me});
var mages = scope.getUnits({type: "Mage", player: me});
var archers = scope.getUnits({type: "Archer", player: me});
var units = scope.getUnits({notOfType: "Worker", player: me});
var iunits = scope.getUnits({notOfType: "Worker", player: me, order: "Stop"});
var enemyUnits = scope.getUnits({notOfType: "Worker", enemyOf: me});
var Castles = scope.getBuildings({type: "Castle", player: me, onlyFinished: true});
var Houses = scope.getBuildings({type: "House", player: me});
var Guilds = scope.getBuildings({type: "Mages Guild", player: me});
var Towers = scope.getBuildings({type: "Watchtower", player: me});
var Rax = scope.getBuildings({type: "Barracks", player: me});
var Mines = scope.getBuildings({type: "Goldmine"});
var memory = scope.beginnerBot = scope.beginnerBot || {lastTick: null, rest: {}, raided: false, baseGone: {}};
// Each Barracks rests after training for as long as it trained, so the army grows half as fast
var tick = Math.round(scope.getCurrentGameTimeInSec() * 20);
var ticksPassed = memory.lastTick == null ? 0 : tick - memory.lastTick;
memory.lastTick = tick;
var longestRest = 70 * 20; // two Mages, so a Barracks stuck at the supply cap doesn't rest for ever
for(var r = 0; r < Rax.length; r++){
    var raxId = Rax[r].getUnitID();
    var owed = memory.rest[raxId] || 0;
    memory.rest[raxId] = Rax[r].getUnitTypeNameInProductionQueAt(1) ? Math.min(owed + ticksPassed, longestRest) : Math.max(owed - ticksPassed, 0);
}
// The base to attack: the closest living enemy's start, until it is seen to be gone
var myStart = scope.getStartLocationForPlayerNumber(me);
var enemyBuildings = scope.getBuildings({enemyOf: me}).filter(b => !b.isNeutral());
var near = (a, spot, tiles) => (a.getX() - spot.x) * (a.getX() - spot.x) + (a.getY() - spot.y) * (a.getY() - spot.y) < tiles * tiles;
var enemyBase = null;
var enemyBaseDist = Infinity;
for(var e = 0; e < eteams.length; e++){
    var start = scope.playerIsAlive(eteams[e]) && scope.getStartLocationForPlayerNumber(eteams[e]);
    if(!start || memory.baseGone[eteams[e]]){
        continue;
    }
    if(units.some(u => near(u, start, 6)) && !enemyBuildings.some(b => near(b, start, 10))){
        memory.baseGone[eteams[e]] = true;
        continue;
    }
    var startDist = myStart ? (start.x - myStart.x) * (start.x - myStart.x) + (start.y - myStart.y) * (start.y - myStart.y) : 0;
    if(startDist < enemyBaseDist){
        enemyBase = start;
        enemyBaseDist = startDist;
    }
}
var usingMine = [];
var unusedMines = [];
var castleSpot = 0;
var nearestMine = null;
var nearestDist = 99999;
for(var k = 0; k < idleWorkers.length; k++){
    for(var i = 0; i < Mines.length; i++){
        var Mine = Mines[i];
        var dist = Math.pow(Mine.getX() - idleWorkers[k].getX(), 2) + Math.pow(Mine.getY() - idleWorkers[k].getY(), 2);
        if(dist < nearestDist){
            nearestMine = Mine;
            nearestDist = dist;
        }
    }    
}
usingMine.push(nearestMine);
scope.order("Mine", idleWorkers, { unit: nearestMine });
var mined = [];
// The spot with the shortest walk to a goldmine, looked for again only once something blocks it
function castleSpotFor(mine) {
    var known = scope.castleSpot;
    if (!known || known.mine !== mine.getUnitID() || !known.spot || !scope.canBuildAt(known.spot.x, known.spot.y, "castle")) {
        known = scope.castleSpot = {mine: mine.getUnitID(), spot: scope.getClosestBuildSpot("castle", mine)};
    }
    return known.spot && {x: known.spot.x, y: known.spot.y};
}
if(Castles.length < 2 && time > 240){
    saving = 1;
}else{
    saving = 0;
}
if(Castles.length >= 1){
    for(let l = 0; l < Castles.length; l++){
        let nearestunDist = 99999;
        let nearestunMined = null;
        let nearestcDist = 99999;
        let nearestcMine = null;

        for(let i = 0; i < Mines.length; i++){
            let Mine = Mines[i];
            let dist = Math.pow(Mine.getX() - Castles[l].getX(), 2) + Math.pow(Mine.getY() - Castles[l].getY(), 2);
            // Check for nearest unmined mine with at least 5980 gold
            if(Mine.getValue('gold') >= 5980 && dist < nearestunDist){
                nearestunMined = Mine;
                nearestunDist = dist;
            }
            // Check for nearest mine overall
            if(dist < nearestcDist){
                nearestcMine = Mine;
                nearestcDist = dist;
            }
        }
        scope.order("Moveto", Castles, {unit:nearestcMine}); // It will always find the most recent built castle last, so we direct all castles production of workers at one goldmine
        scope.order("Research Fireball", Guilds);
        if(!Castles[l].getUnitTypeNameInProductionQueAt(1)){
            if(workers.length <= 7 * Castles.length){
                scope.order("Train Worker", [Castles[l]]);
            }
        }
        var buildlocation3x3x = Castles[l].getX() - scope.getRandomNumber(-randomNumber, randomNumber);
        var buildlocation3x3y = Castles[l].getY() - scope.getRandomNumber(-randomNumber, randomNumber);
        var spotfound3 = 0;
        if(spotfound3 === 0){
            for(let x=-1; x<=2; ++x){
                for(let y=-1; y<=2; ++y){
                    if(scope.positionIsPathable(buildlocation3x3x + x, buildlocation3x3y + y)){
                        if(scope.getHeightLevel(buildlocation3x3x+x, buildlocation3x3y+y) === scope.getHeightLevel(buildlocation3x3x, buildlocation3x3y)){
                            var spotfound3 = 1;
                        }
                    }
                }
            }
        }
        if(saving == 0){ //Is AI saving?
            //Rest of code goes here
            if(gold >= 180){
                if(supplyDiff <= 3){
                    if(spotfound3 === 1){
                        scope.order("Build House", miningWorkers, {x: buildlocation3x3x, y: buildlocation3x3y});
                    }
                }
            }
            if(gold >= 225){
                if(Houses.length > 0){
                    if(Rax.length < 2*Castles.length){
                        if(spotfound3 === 1){
                            scope.order("Build Barracks", miningWorkers, {x: buildlocation3x3x, y: buildlocation3x3y});
                        }
                    }else if(Rax.length >= 1){
                        if(Guilds.length <= 0){
                            scope.order("Build Mages Guild", miningWorkers, {x: buildlocation3x3x, y: buildlocation3x3y});
                        }
                    }
                }
            }
            for(var r = 0; r < Rax.length; r++){
                if(supplyDiff > 2){
                    if(gold >= 100){
                        if(!Rax[r].getUnitTypeNameInProductionQueAt(1) && !memory.rest[Rax[r].getUnitID()]){
                            if(randomUnit === 1){
                                scope.order("Train Soldier", [Rax[r]]);
                            }else if(randomUnit === 2){
                                scope.order("Train Archer", [Rax[r]]);
                            }else if(randomUnit === 3){
                                if(Guilds.length > 0){
                                    scope.order("Train Mage", [Rax[r]]);
                                }
                            }
                        }
                    }
                }else if(supplyDiff < 2){
                    scope.order("Cancel", Rax[r]);
                }
            }
        }else if(saving == 1){
            if(gold > 350 && castleSpot == 0 && Castles.length < 2 || units.length > 6){
                let castlePosition = nearestunMined && castleSpotFor(nearestunMined);
                if (castlePosition){
                    castleSpot = 1;
                    scope.order("Build Castle", workers, castlePosition);
                }
            }
        }
    }
}
for(var i = 0; i < Mines.length; i++){
    var Mine = Mines[i];
    if(Mine.getValue('gold') < 5900){
        mined.push(Mine);
    }
}
mined = mined.filter(mine => !usingMine.includes(mine));

// At 5 minutes its two oldest units attack alone, which a new player's workers can beat
if(time >= 300 && time < 540 && !memory.raided && enemyBase && units.length >= 2){
    var raiders = units.slice().sort((a, b) => a.getUnitID() - b.getUnitID()).slice(0, 2);
    scope.order("AMove", raiders, enemyBase);
    memory.raided = true;
}
if(time >= 540){
    if(enemyUnits.length > 0){
        scope.order("AMove", units, scope.getCenterOfUnits[enemyUnits]);
    }else if(enemyUnits.length < 1){
        if(enemyBase){
            scope.order("AMove", iunits, enemyBase);
        }else if(mined.length > 0){
            var randomIndex = scope.getRandomNumber(0, mined.length - 1);
            var randomMine = mined[randomIndex];
            scope.order("AMove", iunits, {x: randomMine.getX() + randomc, y: randomMine.getY() + randomc});
        }
    }
}
for(var m = 0; m < mages.length; m++){
    if(randomUnit === 1){
        scope.order("Slow Field", [mages[m]], scope.getCenterOfUnits(enemyUnits));
    }else if(randomUnit == 2 || 3){
        scope.order("Fireball", [mages[m]], scope.getCenterOfUnits(enemyUnits));
    }
}



