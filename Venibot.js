// The defence pass wins over routine movement and mining. Only a Castle
// escort also owns construction and repair. Refresh replaces the last pass,
// and the lease expires even when a scheduled response stops running.
function beginDefenceAssignments(scope,tick,owner){
  const previous=scope.raidGuard;
  const lease={owner,since:tick,until:tick+21,used:new Set()};
  scope.raidGuard=lease;
  if(scope.traceVenibot && previous){
    for(const n of previous.used)if(tick>=previous.until)scope.traceVenibot('assignment/'+n,'expired',previous.owner);
  }
  return lease;
}
function reserveDefender(scope,lease,n){
  lease.used.add(n);
  scope.traceVenibot?.('assignment/'+n,lease.owner,lease.escort);
}
function assignedToConstruction(lease,id){
  return !!lease?.escort && lease.used.has(id);
}
function availableForOrder(scope,name,units,target){
  const lease=scope.raidGuard;
  if(!lease)return units;
  if(Math.round(scope.getCurrentGameTimeInSec()*20)>=lease.until){
    if(scope.traceVenibot)for(const n of lease.used)scope.traceVenibot('assignment/'+n,'expired',lease.owner);
    return units;
  }
  if(lease.escort && name==='Repair' && target?.unit?.getUnitID()===lease.escort)return [];
  if(!['Move','AMove','Attack','Mine','Hold Position'].includes(name) &&
    !(lease.escort && (name==='Repair'||name.startsWith('Build '))))return units;
  return units.filter(u=>!lease.used.has(u.getUnitID()));
}

// All three CPUs send individual field orders through this scope. Keep
// short reactions immediate and spread long ground routes over game ticks.
function installArmyMovement(scope) {
  if(scope.armyMovement)return;
  const send=scope.order.bind(scope), pending=new Map(), last=new Map();
  const stats=scope.armyMovement={deferred:0,sent:0,cancelled:0,suppressed:0,maxDelay:0};
  stats.clearRoutes=()=>{stats.cancelled+=pending.size;pending.clear();last.clear();scheduled=false;};
  const types=new Set(['archer','catapult','gatlinggun','wolf','snake','werewolf','raider','soldier']);
  let tick=-1,used=0,scheduled=false;
  function fits(weight) {
    const now=Math.round(scope.getCurrentGameTimeInSec()*20);
    if(now!==tick){tick=now;used=0;}
    return used+weight<=4;
  }
  function schedule(){
    if(!scheduled&&pending.size){scheduled=true;scope.setTimeout(flush,50);}
  }
  function flush(){
    scheduled=false;
    for(const [key,p] of pending){
      if(!fits(p.weight))break;
      pending.delete(key);
      const u=p.unit,enemy=u.getValue('targetUnit');
      if(!u.getValue('isAlive')||!u.getValue('isActive')||(enemy&&enemy!==p.before)){
        stats.cancelled++;
        last.delete(key);
        continue;
      }
      used+=p.weight;
      stats.sent++;
      stats.maxDelay=Math.max(stats.maxDelay,tick-p.tick);
      last.set(key,p.goal);
      send('AMove',[u],p.goal,false);
    }
    schedule();
  }
  stats.guardOrder=(name,units,target)=>{
    for(const unit of units){
      scope.traceVenibot?.('guard/'+unit.getUnitID(),name,target?.unit?.getUnitID());
      pending.delete(unit.getUnitID());
      last.delete(unit.getUnitID());
    }
    return send(name,units,target);
  };
  scope.order=function(name,units,target,shift){
    const u=units.length===1?units[0]:null;
    // Wolf Cover refreshes a pack's route as a group, including late arrivals.
    // Staggering or dropping a repeated order separates the first Wolves.
    if(scope.venibotSelection?.name==='beast')return send(name,units,target,shift);
    if(u && scope.seven?.returningGuns?.has(u.getUnitID()))return;
    if(u&&name==='AMove'&&!shift&&target&&!target.unit&&types.has(u.getTypeId())){
      const key=u.getUnitID(),old=last.get(key),goal={x:target.x,y:target.y};
      // Compare requested destinations, since pathfinding can snap a blocked tile.
      // A stopped unit, lost route or intervening command always gets a fresh order.
      if(!scope.seven?.packDefense && old&&old.x===goal.x&&old.y===goal.y&&u.getCurrentOrderName()==='AMove'&&u.getValue('path')?.length){
        if(pending.delete(key))stats.cancelled++;
        stats.suppressed++;
        return;
      }
      const distance=Math.hypot(u.getX()-goal.x,u.getY()-goal.y);
      if(distance>16 && !(scope.seven?.packDefense && distance<40)){
        const weight=distance>75?2:1;
        if(!fits(weight)||pending.size){
          const prior=pending.get(key);
          if(!prior)stats.deferred++;
          pending.set(key,{unit:u,goal,weight,before:u.getValue('targetUnit'),tick:prior?.tick??tick});
          schedule();
          return;
        }
        used+=weight;
      }
      if(pending.delete(key))stats.cancelled++;
      last.set(key,goal);
    }else{
      for(const unit of units){
        const key=unit.getUnitID();
        if(pending.delete(key))stats.cancelled++;
        last.delete(key);
      }
    }
    return send(name,units,target,shift);
  };
}
installArmyMovement(scope);

// Keep the commander's route when siege micro has no target to fire on.
function continuingMarch(u,goal){
  const order=u.getCurrentOrderName();
  if((order!=='AMove' && order!=='Move') || !u.getValue('path')?.length)return false;
  const dest=u.getValue('target');
  if(!dest)return false;
  const far=Math.hypot(u.getX()-goal.x,u.getY()-goal.y)>16;
  return far || (order==='AMove' && dest.px===goal.x && dest.py===goal.y);
}

// Preserve the tower-free opening policy throughout play. Some controllers
// still budget for towers. Deny the request at the shared boundary until a
// separate economy experiment can measure the effect of changing that budget.
function constructionAllowed(command){
  return command!=='Build Watchtower';
}

// Apply policy to routine requests before route scheduling. Defensive jobs
// own reservations and send their tactical orders via guardOrder.
function installOrderPolicy(scope){
  if(scope.orderPolicyInstalled)return;
  const dispatch=scope.order;
  scope.order=function(name,units,target,shift){
    if(!constructionAllowed(name)){
      scope.traceVenibot?.('construction',name,'blocked by policy');
      return;
    }
    const available=availableForOrder(scope,name,units,target);
    if(!available.length)return;
    return dispatch.call(scope,name,available,target,shift);
  };
  scope.orderPolicyInstalled=true;
}
installOrderPolicy(scope);

// getBuildings includes remembered buildings. Only use a tower's current
// state when a tile of its footprint is visible (Team.canSeeUnit, onlyNow).
function towerInSight(scope,b){
  const size=b.getFieldValue('size');
  const x=b.getX()+1-size/2,y=b.getY()+1-size/2;
  for(let i=0;i<size;i++)for(let j=0;j<size;j++)
    if(scope.canSeeField(x+i,y+j))return true;
  return false;
}

// A visible foundation has the same eventual reach as a finished tower.
// Use the actual Castle footprint, not the map's spawn marker.
function towerCanHit(tower,building){
  return Math.hypot(tower.getX()-building.getX(),tower.getY()-building.getY())<=
    tower.getEffectiveValue('range')+tower.getEffectiveValue('radius')+building.getEffectiveValue('radius');
}

// Called once per AI update. Chat is drained by the game after each update.
// A message stamped 9.95 may first be visible on the 10.1 second update.
function chooseOpening(scope, forced) {
  let pick=scope.venibotSelection;
  if (!pick) {
    const roll=scope.getRandomNumber(0,2);
    pick=scope.venibotSelection={name:forced || ['og','beast','mech'][roll],locked:!!forced};
  }
  if (pick.locked) return pick;
  const labels={og:'Archer/Catapult',beast:'Wolf Cover',mech:'Mech',
    raiders:'one-base Raiders','2rax':'two-Barracks Archers'};
  for (const message of scope.chatMessages || []) {
    if (!(message.timeSeconds<10)) continue;
    const match=/^venibot (og|beast|mech|raiders|2rax)$/.exec(message.text.trim().toLowerCase());
    if (!match) continue;
    if (pick.name!==match[1]) {
      // Only mining and Worker training can have escaped the provisional controller.
      // Discard its wall, reservations and jobs. Never initialise two controllers on one tick.
      pick.debug=scope.seven?.chatDebug;
      pick.mines={...scope.seven?.jobMines};
      delete scope.seven;
    }
    pick.name=match[1];
    pick.locked=true;
    scope.chatMsg('Venibot: '+labels[pick.name]+' selected.');
    return pick;
  }
  pick.locked=scope.getCurrentGameTimeInSec()>=10;
  return pick;
}

function runOpening(scope, pick, update) {
  if (pick.locked) {
    if (pick.deferred) {
      // The previous plan may have reserved a builder for a suppressed command.
      pick.mines??={...scope.seven?.jobMines};
      pick.debug??=scope.seven?.chatDebug;
      delete scope.seven;
      delete pick.deferred;
    }
    if(pick.name!=='beast' && pick.name!=='mech')return update(scope);
  }
  // Keep the ordinary opening economy running. A custom start with extra gold
  // must not spend it on faction-specific construction before chat closes.
  const send=scope.order, later=scope.setTimeout;
  if(!pick.locked)scope.order=function(name,...args) {
    if (name==='Mine' || name==='Train Worker' || name==='Moveto')
      return send.call(scope,name,...args);
    pick.deferred=true;
    return false;
  };
  // A tower switch also invalidates scheduled faction micro after the chat window.
  const name=pick.name;
  scope.setTimeout=function(callback,delay,...args) {
    return later.call(scope,()=>{if(pick.name===name)callback(...args);},delay);
  };
  try { return update(scope); }
  finally { scope.order=send; scope.setTimeout=later; }
}

// Check native buildings before either faction can spend gold or map unit roles.
// Keep OG selected even if the builders retreat or the towers disappear in fog.
function switchForTowers(scope,pick){
  if(pick.name!=='mech' && pick.name!=='beast')return;
  const now=scope.getCurrentGameTimeInSec();
  const me=scope.getMyPlayerNumber();
  const start=scope.seven?.start || scope.getStartLocationForPlayerNumber(me);
  if(!start)return;
  const threat=scope.getBuildings({enemyOf:me}).filter(b=>
    b.getTypeName()==='Watchtower' && !b.isNeutral() &&
    Math.hypot(b.getX()-start.x,b.getY()-start.y)<36 &&
    towerInSight(scope,b) &&
    (!b.getEffectiveValue('isInvisible') || b.getValue('isDetectedUntil')>=Math.round(now*20)));
  if(!threat.length)return;
  const castles=scope.getBuildings({player:me}).filter(b=>b.getTypeName()==='Castle'&&!b.isUnderConstruction());
  if(!castles.length || (scope.seven?.startingCastleId!=null &&
      castles[0].getUnitID()!==scope.seven.startingCastleId))return;
  if(now<180 ? castles.length!==1 : !threat.some(b=>towerCanHit(b,castles[0])))return;
  // Towers can block the route planner. Preserve only the surveyed Castle site.
  const site=scope.seven?.naturalOpening || scope.seven?.groundBeast?.wall;
  if(site?.castle)pick.towerSite={mine:site.mine,castle:{x:site.castle.x,y:site.castle.y}};
  pick.towerFrom=pick.name;
  switchToOG(scope,pick);
}

function switchToOG(scope,pick){
  scope.traceVenibot?.('handoff',pick.name,pick.towerFrom?'tower':'workers');
  pick.name='og';
  pick.locked=true;
  pick.debug=scope.seven?.chatDebug;
  pick.mines={...(scope.seven?.groundBeast?.jobs || scope.seven?.jobMines)};
  delete scope.seven;
  scope.armyMovement?.clearRoutes?.();
}

// Reuse the opening's opponent slots. Only chat needs display names.
// Strip message delimiters before passing names to the worker chat protocol.
function greetOpponents(scope) {
  const players=typeof game!=='undefined' && game?.players;
  const names=[];
  for(const n of scope.seven?.mapIntel?.opponents || []){
    const name=players?.[n]?.name;
    if(typeof name!=='string')continue;
    const label=name.replace(/[$~\r\n]/g,'').trim();
    if(label)names.push(label);
  }
  scope.chatMsg(names.length?'gl hf, '+names.join(', '):'gl hf');
}

// A sighting at the natural can precede a dive into the main.
function observeRaid(scope,bases,visible,now){
  if(bases.some(b=>visible.some(e=>e.type==='Raider' && Math.hypot(e.x-b.x,e.y-b.y)<25)))scope.seven.lastRaid=now;
}

// A single update can contain several bases. Keep the global contact clock
// for parity, but assess exposure at the relevant Castle pair separately.
function assessRaids(scope,me,gap){
  const raiders=scope.getUnits({enemyOf:me,type:'Raider'}).filter(e=>
    !e.isNeutral() && scope.canSeeField(e.getX(),e.getY()) &&
    (!e.getEffectiveValue('isInvisible') || e.getValue('isDetectedUntil')>=Math.round(scope.getCurrentGameTimeInSec()*20)));

  const bases=scope.getBuildings({player:me}).filter(b=>['Castle','Barracks','Workshop','Wolves Den'].includes(b.getTypeName()));
  const inside=raiders.filter(e=>bases.some(b=>gap(e,b)<=16));
  const clock=scope.getCurrentGameTimeInSec();
  scope.traceVenibot?.('raiders',inside.length);
  if(inside.length)scope.raidContact=clock;
  // Keep the interception line in position between successive Raiders.
  const melee=bases.some(b=>b.getTypeName()==='Wolves Den');
  const regroup=clock-scope.raidContact<80;
  const castles=bases.filter(b=>b.getTypeName()==='Castle');
  const site=castles.length===2 && castles.find(b=>b.isUnderConstruction());
  return {raiders,bases,inside,clock,melee,regroup,castles,site};
}

function assessCastleRaid(inside,home,natural,gap){
  const threats=home?inside.filter(e=>gap(e,natural)<13 || gap(e,home)<16):[];
  const contact=threats.some(e=>gap(e,natural)<12 || gap(e,home)<15);
  return {threats,contact};
}

// Close the distance as a pack. Inside five tiles, chase at 3:1.
// Take a closer 2:1 fight or cover exposed Workers. A wounded Raider
// can draw the pack up to two tiles farther than the nearest target.
function wolfScreen(pack,enemies,back,gap,attack,issue,protectedUnits=[]){
  for(const u of pack){
    const near=pack.filter(v=>gap(u,v)<9);
    const score=e=>gap(u,e)+Math.min(2,e.getCurrentHP()/55);
    const mark=enemies.slice().sort((a,b)=>score(a)-score(b))[0];
    const distance=gap(u,mark);
    const opposition=enemies.filter(e=>gap(e,mark)<7).length;
    const cover=protectedUnits.some(w=>gap(w,mark)<4);
    if(distance>5 || distance<1.6 || cover || near.length>=3*opposition ||
       near.length>=2*opposition && distance<4){
      attack(u,mark);
      continue;
    }
    const ally=pack.filter(v=>v!==u && gap(v,mark)>distance+1)
      .sort((a,b)=>gap(a,u)-gap(b,u))[0];
    const p=ally?{x:ally.getX(),y:ally.getY()}:back;
    if(distance<4 || ally)issue('Move',u,p);
    else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
  }
}

// One tactical context per response. Only the planner chooses the defenders.
function guardTactics({id,gap,issue,claimDefender,inside,wallPost,main,castles,canRepair}){
  function attack(u,e){
    claimDefender(id(u));
    if(u.getCurrentOrderName()!=='Attack'||u.getValue('targetUnit')?.id!==id(e))
      issue('Attack',u,{unit:e});
  }
  function coveredShot(u,e){
    const reach=u.getEffectiveValue('range')+0.5;
    if(!wallPost || gap(u,e)<=reach)return true;
    const fromWall=v=>Math.hypot(v.getX()-wallPost.x,v.getY()-wallPost.y);
    return fromWall(u)<5.5 && fromWall(e)<=5.5+reach;
  }
  // Keep firing when a pair has made contact. A repeated retreat
  // order cancels the shot even when there is no open path out.
  function standGround(u){
    if(u.getTypeName()!=='Gatling Gun')return false;
    const close=inside.filter(e=>gap(u,e)<=u.getEffectiveValue('range'));
    if(close.length<2 || !close.some(e=>gap(u,e)<2))return false;
    close.sort((a,b)=>a.getCurrentHP()-b.getCurrentHP() || id(a)-id(b));
    attack(u,close[0]);
    return true;
  }
  function behind(front,tiles){
    const k=tiles/Math.max(1,gap(main,front));
    return {x:front.getX()+(main.getX()-front.getX())*k,y:front.getY()+(main.getY()-front.getY())*k};
  }
  function assemble(u,p){
    claimDefender(id(u));
    if(Math.hypot(u.getX()-p.x,u.getY()-p.y)>1.7)issue('Move',u,p);
    else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
  }
  // Regenerating Wolves can return once they heal. Repairable guns can
  // stay closer to the front and rejoin sooner than Archers.
  const threshold=u=>u.getEffectiveValue('range')<2?52:u.getFieldValue('isMechanical')?82:90;
  function fallBack(u,depth){
    const home=castles[0],natural=castles[1];
    const k=depth/Math.max(1,gap(home,natural));
    const x=natural.getX()+k*(home.getX()-natural.getX()),y=natural.getY()+k*(home.getY()-natural.getY());
    if(Math.hypot(x-u.getX(),y-u.getY())>3)issue('Move',u,{x,y});
    else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
  }
  // Allocate one nearby Worker per damaged gun before doubling up.
  // A Repair order from across the fight is still only an approach.
  function repairGuns(fighters,crew){
    const repairing=new Set();
    if(!canRepair())return repairing;
    const guns=fighters.filter(u=>u.getTypeName()==='Gatling Gun' &&
      u.getCurrentHP()<u.getEffectiveValue('hp')).sort((a,b)=>a.getCurrentHP()-b.getCurrentHP());
    for(const extra of [false,true])for(const gun of guns){
      if(extra && inside.filter(e=>gap(e,gun)<3).length<2)continue;
      const current=w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===id(gun);
      const active=w=>current(w) && gap(w,gun)<1.5;
      const w=crew.filter(w=>!repairing.has(id(w)) && gap(w,gun)<7 && w.getCurrentHP()>50)
        .sort((a,b)=>Number(active(b))-Number(active(a)) || gap(a,gun)-gap(b,gun) || id(a)-id(b))[0];
      if(!w)continue;
      claimDefender(id(w));
      repairing.add(id(w));
      if(!current(w))issue('Repair',w,{unit:gun});
    }
    return repairing;
  }
  return {attack,coveredShot,standGround,behind,assemble,threshold,fallBack,repairGuns};
}

// Pair each wounded crew member with at most one relief Worker.
function workerRelief({group,byId,miners,byDistance,natural,home,mine,id,gap,claimDefender,issue,excluded}){
  const relief=group.relief;
  const healthy=w=>w.getCurrentHP()>=w.getEffectiveValue('hp');
  const reserved=new Set(Object.values(relief));
  const candidates=miners.filter(w=>id(w)!==excluded && healthy(w) && !group.workers.includes(id(w)) &&
    id(w)!==group.builder && !reserved.has(id(w))).sort(byDistance(natural));
  function release(w){
    if(!w)return;
    claimDefender(id(w));
    if(!healthy(w) && !group.returning.includes(id(w)))group.returning.push(id(w));
    if(mine)issue('Mine',w,{unit:mine});
    else issue('Move',w,{x:home.getX(),y:home.getY()});
  }
  // Keep the macro controller from redirecting a retreating Worker
  // to the new mine or another repair before it reaches home.
  group.returning=group.returning.filter(n=>{
    const w=byId(n);
    if(!w || gap(w,home)<6)return false;
    claimDefender(n);
    if(w.getCurrentOrderName()!=='Mine')release(w);
    return true;
  });
  // A reserve belongs to one wounded Worker. It doesn't count as a
  // second escort while travelling, and takes over immediately on death.
  const incoming=[];
  function rotate(n){
    const w=byId(n);
    let next=byId(relief[n]);
    if(!w || !healthy(w)){
      next ||= candidates.shift();
      if(!w || w.getCurrentHP()<=group.hit || next && gap(next,w)<=4){
        release(w);
        delete relief[n];
        return next;
      }
      if(next){
        relief[n]=id(next);
        incoming.push([next,w]);
      }
    }
    return w;
  }
  function dismiss(n){
    release(byId(n));
    release(byId(relief[n]));
    delete relief[n];
  }
  return {candidates,rotate,dismiss,incoming};
}

function resumeMining({castles,inside,melee,site,clock},{scope,id,gap,own,claimDefender,issue,army,miners,used}){
  // Keep a wounded escort on its home assignment while the natural
  // is contested. The interception logic otherwise swaps injured miners.
  if(scope.raidRecovery){
    for(const w of own){
      const base=scope.raidRecovery[id(w)];
      if(!base)continue;
      const castle=castles.find(c=>id(c)===base);
      if(!castle || inside.some(e=>gap(e,castle)<15) || w.getCurrentHP()>=w.getEffectiveValue('hp')){
        delete scope.raidRecovery[id(w)];
        continue;
      }
      const mine=scope.getBuildings({type:'Goldmine'}).find(m=>gap(m,castle)<12);
      if(!mine)continue;
      claimDefender(id(w));
      if(w.getCurrentOrderName()!=='Mine' || w.getValue('goldMine')?.id!==id(mine))issue('Mine',w,{unit:mine});
    }
  }
  // Replace displaced miners once ranged units can cover the route.
  if(!melee && castles.length===2 && !site && clock-scope.raidContact<35 && army.length>=2){
    const natural=castles[1],home=castles[0];
    const mine=scope.getBuildings({type:'Goldmine'}).find(m=>gap(m,natural)<12);
    const assigned=w=>mine && (w.getValue('goldMine')?.id===id(mine) || scope.seven?.jobMines?.[id(w)]===id(mine));
    const near=miners.filter(w=>!used.has(id(w)) && (gap(w,natural)<11 || assigned(w))).length;
    if(mine && near<6 && army.some(u=>gap(u,natural)<9)){
      const send=miners.filter(w=>gap(w,natural)>=11 && w.getCurrentHP()>95 && gap(w,home)<10 && !assigned(w) && !used.has(id(w)))
        .sort((a,b)=>gap(a,natural)-gap(b,natural));
      for(const w of send.slice(0,Math.min(6-near,Math.max(0,send.length-7)))){
        claimDefender(id(w));issue('Mine',w,{unit:mine});
        if(scope.seven?.jobs)scope.seven.jobs[id(w)]=id(natural);
        if(scope.seven?.jobMines)scope.seven.jobMines[id(w)]=id(mine);
      }
    }
  }
}

function planRaidResponse(scope,pick,{raiders,bases,inside,clock,melee,regroup,castles,site}){
  // Recall the whole opening pack on field contact. Losing vision must
  // not release one Wolf back to the outgoing rush before the others.
  const den=melee && bases.find(b=>b.getTypeName()==='Wolves Den');
  const recall=pick.name==='beast' && den && (site || castles.length===1) && clock<300;
  if(recall && raiders.length)scope.packRecall=clock;
  const returning=recall && clock-scope.packRecall<80;
  if(!regroup && !returning)delete scope.raidRecovery;
  if(!returning && !inside.length && !regroup && !site && !scope.castleGuard)return false;
  const reason=returning?'recall':scope.castleGuard?'escort':inside.length?'intercept':regroup?'regroup':'construction';
  scope.traceVenibot?.('raid-plan',reason);
  return {den,returning};
}

function escortSize(pick,count,fighters){
  if(pick.name==='beast')return Math.max(0,3*count-fighters);
  return (pick.name==='mech'?count:2)+2*Math.max(0,count-fighters);
}

// Return undefined to pass control to the next response. A boolean owns
// this update and determines whether subsecond reassessment is needed.
function runCastleEscort(assessment,team,tactics){
  const {inside,clock,melee,castles,site}=assessment;
  const {scope,pick,id,gap,lease,wallPost,claimDefender,issue,army,miners,own}=team;
  const {attack,coveredShot,standGround,repairGuns}=tactics;
  // One escort for the first natural. Keep the builder out of the
  // strength calculation and retain the same Workers between contacts.
  const natural=site;
  const home=natural && castles.find(c=>c!==natural && !c.isUnderConstruction());
  const {threats,contact}=assessCastleRaid(inside,home,natural,gap);
  const escort=scope.castleGuard;
  if(escort && (!home || id(site)!==escort.site)){
    // Hand off the local crew before the economy balances the two mines.
    // A destroyed foundation has no drop-off to transfer to.
    delete scope.castleGuard;
    const main=castles.find(c=>id(c)!==escort.site && !c.isUnderConstruction());
    const mines=scope.getBuildings({type:'Goldmine'});
    const mineAt=c=>c && mines.find(m=>gap(m,c)<12);
    const completed=castles.find(c=>id(c)===escort.site && !c.isUnderConstruction());
    const local=mineAt(completed),safe=mineAt(main);
    const crew=new Set([escort.builder,...escort.workers,...Object.values(escort.relief),...escort.returning]);
    for(const w of own){
      if(!crew.has(id(w)))continue;
      const transfer=local && w.getCurrentHP()>escort.hit && !escort.returning.includes(id(w));
      if(!transfer && safe && local)(scope.raidRecovery ||= {})[id(w)]=id(main);
      const mine=transfer?local:safe;
      if(!mine)continue;
      if(scope.seven?.jobs)scope.seven.jobs[id(w)]=id(transfer?completed:main);
      if(scope.seven?.jobMines)scope.seven.jobMines[id(w)]=id(mine);
      if(scope.seven?.groundBeast?.jobs)scope.seven.groundBeast.jobs[id(w)]=id(mine);
      issue('Mine',w,{unit:mine});
      claimDefender(id(w));
    }
    return false;
  }
  if(home && (escort || contact)){
    const group=scope.castleGuard ||= {site:id(natural),workers:[],relief:{},returning:[],count:0};
    const byDistance=point=>(a,b)=>gap(a,point)-gap(b,point) || id(a)-id(b);
    const workers=own.filter(w=>w.getTypeName()==='Worker');
    const building=w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===id(natural);
    const type={og:'Archer',mech:'Gatling Gun',beast:'Wolf'}[pick.name];
    const fighters=army.filter(u=>u.getTypeName()===type).sort(byDistance(natural));
    threats.sort(byDistance(home));
    if(threats.length){
      group.count=threats.length;
      group.seen=clock;
      group.strength=threats.reduce((sum,e)=>sum+e.getCurrentHP()/e.getEffectiveValue('hp'),0);
      group.hit=Math.max(...threats.map(e=>{
        const tags=e.getFieldValue('dmgModifierAttributes') || [];
        const i=tags.indexOf('isBiological');
        return e.getEffectiveValue('dmg')+(i<0?0:e.getFieldValue('dmgModifierAddition')[i]);
      }));
    }
    // Keep the minimum pair in place when the Raider ducks into fog.
    const count=clock-group.seen<3?group.count:1;
    // Only defenders that have joined the group can replace escorts.
    const nearbyFighters=fighters.filter(u=>gap(u,fighters[0])<=6).length;
    const needed=escortSize(pick,count,nearbyFighters);
    const mine=scope.getBuildings({type:'Goldmine'}).find(m=>gap(m,home)<12);
    const byId=n=>workers.find(w=>id(w)===n);
    const {candidates,rotate,dismiss,incoming}=workerRelief({group,byId,miners,byDistance,natural,home,mine,
      id,gap,claimDefender,issue,excluded:scope.seven?.groundBeast?.build?.builder});
    if(!group.builder){
      const initial=workers.find(w=>building(w) && !group.workers.includes(id(w)));
      if(initial)group.builder=id(initial);
    }
    // If a relief Worker took over construction, keep it on site
    // when a new soldier frees an escort. Replace a lost crew member
    // even when the army no longer needs any extra escorts.
    const working=group.workers.findIndex(n=>byId(n) && building(byId(n)));
    if(working>=0 && byId(group.builder)){
      [group.builder,group.workers[working]]=[group.workers[working],group.builder];
    }
    const builder=rotate(group.builder) || candidates.shift();
    group.builder=builder && id(builder);
    for(const n of group.workers.splice(needed))dismiss(n);
    const team=group.workers.map(rotate).filter(Boolean);
    while(team.length<needed && candidates.length)team.push(candidates.shift());
    group.workers=team.map(id);
    const line=fighters.concat(team);
    for(const u of line)claimDefender(id(u));
    if(builder)claimDefender(id(builder));
    lease.escort=id(natural);
    lease.owner='castle-escort';
    const lead=fighters[0] || team[0] || builder;
    if(!lead)return true;
    const nearby=u=>gap(u,lead)<=6;
    const enough=team.filter(nearby).length>=needed;
    const distance=Math.max(1,gap(home,natural));
    const dx=(home.getX()-natural.getX())/distance,dy=(home.getY()-natural.getY())/distance;
    const depth=u=>(u.getX()-natural.getX())*dx+(u.getY()-natural.getY())*dy;
    const point=(u,d,side=0)=>({x:u.getX()+dx*d-dy*side,y:u.getY()+dy*d+dx*side});
    function move(u,p,tolerance=1){
      if(Math.hypot(p.x-u.getX(),p.y-u.getY())>tolerance)issue('Move',u,p);
      else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
    }
    for(const [reserve,w] of incoming){
      claimDefender(id(reserve));
      move(reserve,point(w,1));
    }
    const target=threats[0];
    const dive=target && gap(target,home)<15 && gap(target,home)<gap(target,natural);
    const danger=threats.some(e=>gap(e,natural)<12);
    // First contact still needs the complete escort. Once formed, a
    // Worker handoff alone shouldn't break the line against wounded Raiders.
    if(enough)group.formed=true;
    const hold=group.formed && group.strength<2 && nearbyFighters>0;
    const retreat=!enough && !hold && (danger || clock-group.seen<3);
    // Meet just behind the construction site when the only escorts
    // are miners still crossing from the main.
    const meetingDepth=Math.min(distance-2,pick.name==='og' && fighters.length?Math.max(6,depth(lead)+4):7);
    const pocket=pick.name==='mech' && wallPost;
    const meet=pocket || point(natural,meetingDepth);
    // Membership persists for relief and mine handoff. Jobs are chosen
    // afresh every 200 ms, including for the original Castle builder.
    const crew=team.concat(builder || []);
    // Don't pull the construction crew after a melee pack chasing
    // across the map. Ranged units still need their close screen.
    const pressed=threats.some(e=>(!melee || builder && gap(e,builder)<2) &&
      (needed?fighters.concat(crew):crew).some(u=>
        gap(e,u)<3 && e.getValue('targetUnit')?.id===id(u)));
    const separated=builder && danger && gap(lead,builder)>8 && gap(lead,natural)>8;
    const construct=!pressed && (dive || !retreat && !separated);
    // When the Raiders disengage, resume construction immediately.
    // Otherwise the closest available Worker can even relieve a builder
    // who is still keeping a damaged Gatling alive.
    const chooseBuilder=pool=>pool.find(building) ||
      pool.slice().sort(byDistance(natural))[0];
    const resume=construct && !danger && chooseBuilder(crew);
    const repairing=repairGuns(fighters,crew.filter(w=>w!==resume));
    const available=crew.filter(w=>!repairing.has(id(w)));
    const constructor=resume || construct && chooseBuilder(available);
    if(constructor && !building(constructor))issue('Repair',constructor,{unit:natural});
    // Cover the working side of the foundation, even if the Raider
    // skirts the far edge just outside our pursuit radius.
    const covering=pick.name==='mech' && constructor && building(constructor) && gap(constructor,natural)<5;
    const post=covering?point(constructor,1.5):pocket || point(natural,4);
    const nearFighter=e=>fighters.some(u=>gap(e,u)<7);
    const close=threats.filter(e=>nearFighter(e) || !fighters.length && gap(e,lead)<7)
      .sort(byDistance(lead))[0];
    // Wolves need contact on the far side of the Castle as well.
    // Break off once the Raider clears the immediate perimeter.
    const insideLine=e=>depth(e)>=0 && gap(e,natural)<10 || gap(e,natural)<4.5;
    const mark=dive?target:close || target;
    const engage=dive || !mark || melee || !fighters.length || fighters.some(u=>coveredShot(u,mark));
    if(melee && mark && !retreat && (insideLine(mark) || dive || nearbyFighters>=3*threats.length && gap(mark,natural)<7)){
      wolfScreen(fighters,threats,meet,gap,attack,issue,team.concat(builder || []));
    }else for(const u of fighters){
      if(standGround(u))continue;
      if(retreat)move(u,meet);
      else if(covering && mark && gap(mark,constructor)<4 && gap(u,constructor)<10)attack(u,mark);
      else if(mark && (dive || melee || coveredShot(u,mark)) && (dive || insideLine(mark) ||
        gap(u,mark)<=u.getEffectiveValue('range')+0.5))attack(u,mark);
      else move(u,post,1.7);
    }
    for(const [i,w] of available.entries()){
      if(w===constructor)continue;
      if(w===builder && !pressed && !dive && (retreat || separated)){
        move(w,meet);
        continue;
      }
      const offset=(i%2?1:-1)*(1.4+Math.floor(i/2));
      if(melee && !retreat && mark && gap(w,mark)<5 && team.length>=3*threats.length)attack(w,mark);
      else if(!retreat && engage && mark && (dive || insideLine(mark)) && (nearFighter(mark) || !fighters.length)){
        issue('AMove',w,point(mark,0));
      }else{
        if(retreat)move(w,point(natural,meetingDepth,offset),1.3);
        else if(!fighters.length)move(w,point(natural,3,offset),1.3);
        else move(w,point(lead,dive?1:Math.max(-1,-depth(lead)),offset),1.3);
      }
    }
    return true;
  }
}

// Remember the actual foundation, never a unit wrapper. A lost finished
// Castle still goes through ordinary retake planning.
function trackNaturalPad(state,plan,castle,completed){
  if(completed>=2 || !plan?.castle){
    delete state.naturalPad;
    return;
  }
  if(!castle)return;
  const pad=castle.getBuildPosition();
  if(pad && pad.x===plan.castle.x && pad.y===plan.castle.y)
    state.naturalPad={mine:plan.mine,x:pad.x,y:pad.y};
  else delete state.naturalPad;
}

// Only relax spacing inside the original wall. The planner still controls
// funding, safety, mine eligibility and the independent builder assignment.
function recoverNaturalPad(scope,pad,mission,worker,size){
  if(!pad || !worker || !mission?.independentBuilder || mission.mine!==pad.mine ||
     mission.builder!==worker.getUnitID())return;
  const {x,y}=pad;
  for(const cx of [x,x+size-1])for(const cy of [y,y+size-1])
    if(!scope.canSeeField(cx,cy))return;
  if(scope.canBuildAt(x,y,'castle')){
    scope.traceVenibot?.('expansion','recover pad',pad.mine);
    return {x,y,worker};
  }
}

// Return undefined to pass control to the next response. A boolean owns
// this update and determines whether subsecond reassessment is needed.
function defendPerimeter(assessment,team,tactics){
  const {bases,inside,clock,melee,regroup,castles,site}=assessment;
  const {scope,pick,me,id,gap,tick,wallPost,claimDefender,issue,army,miners,own,used}=team;
  const {attack,coveredShot,standGround,repairGuns,threshold,fallBack,assemble}=tactics;
  // Reserve the nearest defenders against small groups bypassing the wall.
  // Leave mixed attacks to the normal combined defense.
  const mixed=regroup && scope.getUnits({enemyOf:me}).some(e=>
    !e.isNeutral() && !['Worker','Raider'].includes(e.getTypeName()) &&
    scope.canSeeField(e.getX(),e.getY()) && castles.some(c=>gap(e,c)<18));
  if(!mixed && bases.length>castles.length && army.length && castles.length>=2 && (inside.length<=2 || melee && !site && army.length>=3) && regroup){
    const home=castles[0],natural=castles[1];
    const threat=inside.slice().sort((a,b)=>gap(a,home)-gap(b,home))[0];
    const line=army.slice().sort((a,b)=>gap(a,home)-gap(b,home));
    // Keep a screen at home when enough of the army can counterattack.
    const front=scope.seven?.mapIntel?.targets?.[0];
    const push=front && !site && (army.length>=17 || scope.raidPush && army.length>=9);
    const guards=melee?line.slice(0,push?Math.max(9,inside.length*3):line.length):line.slice(0,push?6:7);
    if(melee && threat){
      const pack=guards.filter(u=>u.getTypeName()==='Wolf');
      for(const u of pack)claimDefender(id(u));
      wolfScreen(pack,inside,{x:home.getX(),y:home.getY()},gap,attack,issue,miners);
    }
    if(pick.name==='mech')repairGuns(guards,own.filter(w=>w.getTypeName()==='Worker' && !used.has(id(w)) &&
      (!/^(Build |Repair)/.test(w.getCurrentOrderName()||'') ||
        guards.some(g=>id(g)===w.getValue('targetUnit')?.id))));
    // Meet incoming Workers on the expansion route. Only count support
    // close enough to fight, never Workers still crossing from the main.
    for(const u of guards)standGround(u);
    const model=scope.seven?.model;
    if(model && castles.length===2 && threat && gap(threat,natural)<12 && gap(threat,home)>=15){
      for(const w of own){
        if(used.has(id(w)) || w.getTypeName()!=='Worker' || gap(w,natural)>11 || w.getCurrentHP()>95)continue;
        claimDefender(id(w));
        issue('Move',w,{x:home.getX(),y:home.getY()});
      }
      const ranged=guards.filter(u=>!used.has(id(u)) && ['Archer','Gatling Gun'].includes(u.getTypeName()) &&
        u.getCurrentHP()>=threshold(u) && gap(u,natural)<gap(home,natural));
      const helpers=own.filter(w=>!used.has(id(w)) && w.getTypeName()==='Worker' && w.getCurrentHP()>95 &&
        !/^Build /.test(w.getCurrentOrderName()||'') &&
        gap(w,natural)<17 && ranged.some(u=>gap(w,u)<7))
        .sort((a,b)=>gap(a,threat)-gap(b,threat));
      const ready=ranged.filter(u=>gap(u,natural)<11 && coveredShot(u,threat));
      const need=escortSize(pick,inside.length,ready.length);
      const support=helpers.filter(w=>ready.some(u=>gap(u,w)<=6));
      // Once the escort has arrived, use the same commitment as during
      // construction. The predictor may still find a smaller safe fight.
      const formed=ready.length && support.length>=need;
      if(formed){
        for(const u of ready)attack(u,threat);
        for(const w of support.slice(0,need))attack(w,threat);
      }
      if(!formed && ranged.length && ranged.every(u=>coveredShot(u,threat))){
        const snapshot=u=>{
          const a=model.snapshot(u,clock);
          if(a.type==='Worker')a.workerRole='fight';
          if(a.type==='Raider'){
            // Raider Fix allows the first swing immediately. Kill Flash
            // restores the cooldown after each hit. Keep the current ready time.
            a.cooldown=Math.ceil(u.getFieldValue('weaponCooldown'));
            const bonus=u.getFieldValue('dmgModifierAddition');
            a.damage+=Math.max(0,...(bonus || []));
          }
          return a;
        };
        // Estimate a short straight fight. Recheck after each Flash or hit.
        const enemies=inside.map(snapshot);
        const allies=ranged.map(snapshot);
        for(let count=ranged.length===1?1:0;count<=Math.min(3,helpers.length);count++){
          const team=ranged.concat(helpers.slice(0,count));
          const fight=model.simulate(allies.concat(helpers.slice(0,count).map(snapshot)),enemies,'approach',
            {x:natural.getX(),y:natural.getY()},{...scope.seven.config.predictor,horizonTicks:200,protectAssets:true,workerPlans:true});
          if(fight.guardLoss || fight.alive[1] || fight.deadWorkers.length)continue;
          for(const u of team)attack(u,threat);
          break;
        }
      }
      if(!ranged.some(u=>used.has(id(u)))){
        for(const u of ranged){
          claimDefender(id(u));
          if(wallPost)assemble(u,wallPost);
          else fallBack(u,7);
        }
      }
    }
    for(const u of guards){
      if(used.has(id(u)))continue;
      claimDefender(id(u));
      if(threat && gap(threat,home)<15)attack(u,threat);
      else if(melee && threat && gap(threat,natural)<10)attack(u,threat);
      else if(melee)fallBack(u,3);
      else if(castles.length===2 && ['Archer','Gatling Gun'].includes(u.getTypeName()) && u.getCurrentHP()>=threshold(u)){
        if(wallPost)assemble(u,wallPost);
        else fallBack(u,4);
      }else fallBack(u,Math.max(1,gap(home,natural)-4));
    }
    if(push){
      scope.raidPush=true;
      for(const u of line.slice(guards.length)){
        claimDefender(id(u));
        if(u.getCurrentOrderName()!=='AMove' || tick%100<4)issue('AMove',u,front);
      }
    }
    const gold=scope.getBuildings({type:'Goldmine'});
    const mine=gold.find(m=>gap(m,home)<12);
    const exit=gold.find(m=>gap(m,natural)<12);
    // Transfer injured Workers and update the opening's mine assignment.
    const local=own.filter(w=>w.getTypeName()==='Worker' && gap(w,home)<15);
    for(const w of local){
      if(used.has(id(w)))continue;
      if(exit && w.getCurrentHP()<90 && !/^(Build |Repair)/.test(w.getCurrentOrderName()||'')){
        claimDefender(id(w));
        const s=scope.seven;
        if(s?.jobMines)s.jobMines[id(w)]=id(exit);
        if(s?.jobs)s.jobs[id(w)]=id(natural);
        if(s?.groundBeast?.jobs)s.groundBeast.jobs[id(w)]=id(exit);
        if(w.getCurrentOrderName()!=='Mine' || w.getValue('targetUnit')?.id===mine?.getUnitID())issue('Mine',w,{unit:exit});
        continue;
      }
      if(!threat || gap(threat,home)>16)continue;
      if(gap(w,threat)<8 && (threat.getValue('targetUnit')?.id===id(w) || w.getCurrentHP()<90)){
        claimDefender(id(w));
        issue('Move',w,{x:natural.getX(),y:natural.getY()});
      }
    }
    if(threat && gap(threat,home)<12 && guards.filter(u=>gap(u,threat)<5).length<4){
      const team=miners.filter(w=>!used.has(id(w)) && gap(w,threat)<4 && w.getCurrentHP()>=90).sort((a,b)=>gap(a,threat)-gap(b,threat));
      for(const w of team.slice(0,5))attack(w,threat);
    }
    for(const w of miners){
      if(used.has(id(w)))continue;
      const task=w.getCurrentOrderName();
      if(task==='Attack'||task==='AMove'||task==='Move' && gap(w,home)<9){
        const job=scope.seven?.groundBeast?.jobs[id(w)] || scope.seven?.jobMines?.[id(w)];
        const assigned=!site && exit && job===id(exit)?exit:mine;
        if(assigned)issue('Mine',w,{unit:assigned});
      }
      if(threat && gap(w,threat)<6 && (task==='Mine'||task==='Attack'||task==='AMove'))claimDefender(id(w));
    }
    return !!threat;
  }
}

// Use native unit types here, after each opening has assigned its economy.
// Reassess between regular updates because Flash can change the target instantly.
function defendRaids(scope,pick){
  if(!['og','beast','mech'].includes(pick.name))return;
  const me=scope.getMyPlayerNumber();
  const id=u=>u.getUnitID();
  const gap=(a,b)=>Math.hypot(a.getX()-b.getX(),a.getY()-b.getY());
  function respond(){
    const assessment=assessRaids(scope,me,gap);
    const {raiders,bases,inside,melee,regroup,castles,site}=assessment;
    const plan=planRaidResponse(scope,pick,assessment);
    if(!plan)return false;
    const {den,returning}=plan;
    const own=scope.getUnits({player:me}).filter(u=>u.getValue('isActive'));
    const combatants=own.filter(u=>['Archer','Wolf','Gatling Gun','Snake','Catapult'].includes(u.getTypeName()));
    const miners=own.filter(u=>u.getTypeName()==='Worker' && u.getCurrentHP()>50 &&
      !/^(Build |Repair)/.test(u.getCurrentOrderName()||''));
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const lease=beginDefenceAssignments(scope,tick,'raid');
    const used=lease.used,claimDefender=n=>reserveDefender(scope,lease,n);
    const issue=(command,u,target)=>scope.armyMovement.guardOrder(command,[u],target);
    // A ranged defender can step out to fire, but must not follow a
    // retreating Raider around the outside of the opening wall.
    const wallPost=scope.seven?.naturalOpening?.wall?.pocket;
    const main=castles.find(c=>!c.isUnderConstruction());
    const tactics=guardTactics({id,gap,issue,claimDefender,inside,wallPost,main,castles,canRepair:()=>pick.name==='mech'&&scope.getGold()});
    const {attack,standGround,behind,assemble,threshold,fallBack}=tactics;
    if(returning && main && !scope.castleGuard && !inside.some(e=>gap(e,main)<15 || site && gap(e,site)<12)){
      const rally=behind(site || den,site?4:2);
      const pack=combatants.filter(u=>u.getTypeName()==='Wolf');
      // On shorter approaches the builder may still be walking to the
      // foundation. Defend the Den as soon as the pack can fight together.
      const close=inside.filter(e=>gap(e,den)<9);
      const ready=pack.filter(u=>gap(u,den)<8);
      if(!site && close.length && ready.length>=3*close.length){
        for(const u of pack)claimDefender(id(u));
        wolfScreen(pack,close,rally,gap,attack,issue,miners);
      }else for(const u of pack)assemble(u,rally);
      return true;
    }
    // Rotate wounded Wolves while the builder has Worker escorts. Once the
    // crew returns to mining the whole pack must stay available.
    if(pick.name==='beast' && regroup && site && main){
      const resting=scope.restingWolves ||= {};
      for(const u of combatants){
        if(u.getTypeName()!=='Wolf')continue;
        if(u.getCurrentHP()<55)resting[id(u)]=true;
        if(u.getCurrentHP()>=110)delete resting[id(u)];
        if(!resting[id(u)])continue;
        assemble(u,behind(site,7));
      }
    }
    const army=combatants.filter(u=>!used.has(id(u)));
    const team={scope,pick,me,id,gap,tick,lease,wallPost,claimDefender,issue,army,miners,own,used};
    const escort=runCastleEscort(assessment,team,tactics);
    if(escort!==undefined)return escort;
    resumeMining(assessment,team);
    const screen=defendPerimeter(assessment,team,tactics);
    if(screen!==undefined)return screen;
    if(!inside.length){
      if(regroup && castles.length===2){
        for(const u of army){
          claimDefender(id(u));
          fallBack(u,u.getCurrentHP()<threshold(u)?(melee?11:15):1.5);
        }
      }
      return false;
    }
    // Pull attackers back before they chase a Flash out of cover.
    for(const w of miners){
      if(castles.length<2 || used.has(id(w)) || w.getCurrentOrderName()!=='Attack')continue;
      const target=raiders.find(e=>id(e)===w.getValue('targetUnit')?.id);
      if(!target || gap(w,target)<3)continue;
      const base=castles.slice().sort((a,b)=>gap(w,a)-gap(w,b))[0];
      if(base){
        claimDefender(id(w));
        issue('Move',w,{x:base.getX(),y:base.getY()});
      }
    }
    let support=Math.min(2,Math.floor(miners.length/2));
    const wall=bases.find(b=>b.getTypeName()!=='Castle');
    // Keep melee units on the safe side of the wall until the Castle is started.
    if(wall && castles.length===1){
      for(const u of army.filter(u=>u.getEffectiveValue('range')<2)){
        if(gap(wall,u)>=18)continue;
        const e=inside.find(e=>gap(e,u)<12);
        if(!e)continue;
        claimDefender(id(u));
        if(gap(e,wall)<4 && gap(u,e)<3)attack(u,e);
        else if(gap(u,wall)>4 || gap(u,e)<5){
          const base=castles[0];
          const k=4/Math.max(1,gap(base,wall));
          issue('Move',u,{x:wall.getX()+(base.getX()-wall.getX())*k,y:wall.getY()+(base.getY()-wall.getY())*k});
        }else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
      }
    }
    if(castles.length>=2){
      const gold=scope.getBuildings({type:'Goldmine'});
      // With wall support, leave miners on gold and repair only from outside contact.
      support=0;
      for(const gun of army.filter(u=>u.getFieldValue('isMechanical') && u.getCurrentHP()<u.getEffectiveValue('hp'))){
        const crew=miners.filter(w=>!used.has(id(w)) && gap(w,gun)<5 && !inside.some(e=>gap(w,e)<4))
          .sort((a,b)=>gap(a,gun)-gap(b,gun));
        const helping=own.filter(w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===id(gun)).length;
        for(const w of crew.slice(0,Math.max(0,2-helping))){
          claimDefender(id(w));
          issue('Repair',w,{unit:gun});
        }
      }
      const screen=melee?3:4;
      const escape=scope.raidLeave ||= {};
      const homeMine=gold.find(m=>gap(m,castles[0])<12);
      for(const w of own.filter(u=>u.getTypeName()==='Worker')){
        const danger=inside.filter(e=>gap(e,w)<5);
        const task=w.getCurrentOrderName();
        if(!melee && homeMine && gap(w,castles[0])>10 && ((w.getCurrentHP()<95 && inside.some(e=>gap(e,w)<8)) || escape[id(w)]>tick)){
          if(danger.length)escape[id(w)]=tick+100;
          claimDefender(id(w));
          if(task!=='Mine' || w.getValue('targetUnit')?.id!==id(homeMine))issue('Mine',w,{unit:homeMine});
          continue;
        }
        if(!danger.length && task!=='Attack' && task!=='AMove')continue;
        const base=castles.filter(b=>!b.isUnderConstruction()).sort((a,b)=>gap(a,w)-gap(b,w))[0];
        if(!base)continue;
        const mine=gold.find(m=>gap(m,base)<12);
        if(!mine)continue;
        const targeted=danger.some(e=>e.getValue('targetUnit')?.id===id(w));
        if(targeted || danger.length && w.getCurrentHP()<100){
          claimDefender(id(w));
          const cover=[base,mine].sort((a,b)=>Math.min(...danger.map(e=>gap(e,b)))-Math.min(...danger.map(e=>gap(e,a))))[0];
          issue('Move',w,{x:cover.getX(),y:cover.getY()});
        }else if(task==='Attack' && danger.some(t=>gap(w,t)<screen && id(t)===w.getValue('targetUnit')?.id)){
          claimDefender(id(w));
        }else if(['Attack','AMove','Move','Stop'].includes(task) || danger.length && task==='Repair' && !site){
          claimDefender(id(w));
          issue('Mine',w,{unit:mine});
        }
      }
      // Nearby Workers can cover a withdrawal without following a Flash.
      for(const r of inside){
        const crew=miners.filter(w=>w.getCurrentHP()>95 && gap(w,r)<screen && !used.has(id(w))).sort((a,b)=>gap(a,r)-gap(b,r));
        const fighting=melee?0:miners.filter(w=>w.getCurrentOrderName()==='Attack' && w.getValue('targetUnit')?.id===id(r)).length;
        for(const w of crew.slice(0,Math.max(0,2-fighting)))attack(w,r);
      }
      // Concentrate nearby fire while keeping fragile units behind cover.
      const priority=e=>e.getCurrentHP()+Math.min(...castles.map(c=>gap(e,c)))*8;
      const targets=inside.slice().sort((a,b)=>priority(a)-priority(b)||id(a)-id(b));

      for(const u of army){
        const e=targets.find(e=>gap(e,u)<u.getEffectiveValue('range')+1) || targets[0];
        if(gap(u,e)>26)continue;
        const closestCastle=castles.slice().sort((a,b)=>gap(e,a)-gap(e,b))[0];
        const outpost=bases.find(b=>b.getTypeName()==='Workshop' && gap(b,closestCastle)>11 &&
          gap(b,e)+4<gap(closestCastle,e));
        const anchor=outpost || closestCastle;
        const range=u.getEffectiveValue('range');
        claimDefender(id(u));
        if(standGround(u))continue;
        const threatened=inside.filter(t=>gap(t,u)<7 && t.getValue('targetUnit')?.id===id(u));
        const rest=scope.raidRest ||= {};
        if(range>=2 && (threatened.length>=2 || threatened.length && u.getCurrentHP()<130))
          rest[id(u)]=tick+(u.getFieldValue('isMechanical')?30:40);
        if(u.getCurrentHP()<threshold(u) || rest[id(u)]>tick){
          if(threatened.length)issue('Move',u,{x:castles[0].getX(),y:castles[0].getY()});
          else fallBack(u,range<2?11:15);
          continue;
        }
        if(range<2){
          // Favor intruders near the Castle and break off a risky chase.
          const center=castles[1];
          const mark=inside.slice().sort((a,b)=>gap(a,center)-gap(b,center)+(gap(a,u)-gap(b,u)))[0];
          const targeted=threatened.some(t=>gap(t,u)<6);
          const exposed=gap(u,center)>=12 && u.getCurrentHP()<88 && inside.filter(t=>gap(t,u)<6).length>=3;
          if(targeted && u.getCurrentHP()<150)issue('Move',u,{x:castles[0].getX(),y:castles[0].getY()});
          else if(gap(mark,center)<8 || gap(mark,u)<3 && !exposed)attack(u,mark);
          else if(gap(u,center)>5)issue('Move',u,{x:center.getX(),y:center.getY()});
          else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
          continue;
        }
        const fragile=u.getEffectiveValue('hp')<120 || u.getTypeName()==='Catapult';
        if(fragile && inside.some(t=>gap(t,u)<7)){
          issue('Move',u,{x:castles[0].getX(),y:castles[0].getY()});
        }else if(u.getCurrentHP()<(u.getFieldValue('isMechanical')?145:105) && inside.some(t=>gap(t,u)<6)){
          const mine=gold.find(m=>gap(m,anchor)<12) || anchor;
          issue('Move',u,{x:mine.getX(),y:mine.getY()});
        }else if(inside.length>=3 && gap(e,anchor)<8)attack(u,e);
        else if(gap(e,u)<=range+0.7 && (range>2 || gap(e,anchor)<5))attack(u,e);
        else if(gap(u,anchor)>4 || gap(u,e)<5)
          issue('Move',u,{x:anchor.getX(),y:anchor.getY()});
        else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
      }
    }
    // Keep the main controller from transferring the mining line away from cover.
    if(!melee && castles.length===2 && !site && army.some(u=>gap(u,castles[1])<10)){
      const mine=scope.getBuildings({type:'Goldmine'}).find(m=>gap(m,castles[1])<12);
      for(const w of miners){
        if(used.has(id(w)) || w.getCurrentHP()<95 || !mine || gap(w,castles[1])>11)continue;
        claimDefender(id(w));
        const source=w.getValue('goldMine')?.id;
        if(w.getCurrentOrderName()!=='Mine' || source!=null && source!==id(mine))issue('Mine',w,{unit:mine});
        if(scope.seven?.jobs)scope.seven.jobs[id(w)]=id(castles[1]);
        if(scope.seven?.jobMines)scope.seven.jobMines[id(w)]=id(mine);
      }
    }
    // Tie-break by proximity to the economy, then by ID. Keep separate fights local.
    const score=e=>e.getCurrentHP()+4*Math.min(...bases.map(b=>gap(e,b)));
    for(const e of inside.sort((a,b)=>score(a)-score(b)||id(a)-id(b))){
      const nearby=army.filter(u=>!used.has(id(u)) && gap(u,e)<=32)
        .sort((a,b)=>gap(a,e)-gap(b,e)||id(a)-id(b));
      // A lone melee defender cannot trade hits through a Raider cooldown.
      // Draw the pursuit toward the nearest staffed Castle until help arrives.
      const refuge=bases.filter(b=>b.getTypeName()==='Castle' && !b.isUnderConstruction())
        .sort((a,b)=>gap(a,e)-gap(b,e)||id(a)-id(b))[0];
      // A forward Workshop may sit on the route between the two mines.
      const post=bases.filter(b=>b.getTypeName()==='Castle' ||
        (b.getTypeName()==='Workshop' && gap(b,e)<10)).sort((a,b)=>gap(a,e)-gap(b,e))[0];
      for(const u of nearby.slice(0,8)){
        // Meet the Worker screen without running past it to the main.
        if(['Archer','Gatling Gun'].includes(u.getTypeName()) && !nearby.some(v=>v!==u && gap(v,u)<7) &&
           !miners.some(w=>gap(w,u)<5 && gap(w,e)<6)){
          const threat=raiders.slice().sort((a,b)=>gap(a,u)-gap(b,u)||id(a)-id(b))[0];
          const distance=gap(u,threat);
          const screen=miners.filter(w=>gap(w,u)<6 || gap(w,e)<10 ||
            (w.getCurrentOrderName()==='Attack' && w.getValue('targetUnit')?.id===id(e)))
            .sort((a,b)=>gap(a,u)-gap(b,u)||id(a)-id(b))[0];
          claimDefender(id(u));
          if(distance>=8 && (!screen || gap(screen,u)<3)){
            if(u.getCurrentOrderName()!=='Hold Position' || tick%20<4)issue('Hold Position',u);
            continue;
          }
          const anchor=screen || refuge;
          if(anchor){
            const d=Math.max(1,gap(u,anchor));
            const stride=Math.min(1,4/d);
            const x=u.getX()+(anchor.getX()-u.getX())*stride;
            const y=u.getY()+(anchor.getY()-u.getY())*stride;
            const separation=Math.hypot(x-threat.getX(),y-threat.getY());
            if(separation>=Math.min(7,distance+1)){
              issue('Move',u,{x,y});
              continue;
            }
          }
          // A Raider may Flash between the defender and its reinforcements.
          const k=4/Math.max(distance,0.1);
          issue('Move',u,{x:u.getX()+(u.getX()-threat.getX())*k,y:u.getY()+(u.getY()-threat.getY())*k});
          continue;
        }
        if(post && castles.length>1 && gap(e,post)>6 && gap(e,u)>u.getEffectiveValue('range')+0.7 && !miners.some(w=>gap(w,e)<3)){
          claimDefender(id(u));
          if(gap(u,post)>4)issue('Move',u,{x:post.getX(),y:post.getY()});
          else if(u.getCurrentOrderName()!=='Hold Position')issue('Hold Position',u);
        }else if(u.getEffectiveValue('range')<2 && refuge && gap(u,refuge)>7 &&
           nearby.filter(v=>gap(v,u)<7).length<3 && !miners.some(w=>gap(w,u)<5)){
          claimDefender(id(u));
          issue('Move',u,{x:refuge.getX(),y:refuge.getY()});
        }else attack(u,e);
      }
      if(!support || !bases.some(b=>gap(e,b)<9))continue;
      for(const gun of nearby){
        if(!gun.getFieldValue('isMechanical') || gun.getCurrentHP()>=gun.getEffectiveValue('hp') || !scope.getGold())continue;
        const repairing=own.filter(w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===id(gun));
        const crew=miners.filter(w=>!used.has(id(w)) && gap(w,gun)<12)
          .sort((a,b)=>gap(a,gun)-gap(b,gun)||id(a)-id(b));
        for(const w of crew.slice(0,Math.min(support,Math.max(0,2-repairing.length)))){
          claimDefender(id(w));
          support--;
          issue('Repair',w,{unit:gun});
        }
      }
      const help=miners.filter(w=>!used.has(id(w)) && gap(w,e)<3)
        .sort((a,b)=>gap(a,e)-gap(b,e)||id(a)-id(b));
      for(const w of help.slice(0,Math.min(support,Math.max(0,7-nearby.length)))){
        attack(w,e);
        support--;
      }
    }
    return true;
  }
  if(respond())for(const ms of [200,400,600,800])scope.setTimeout(respond,ms);
}

const firstUpdate=!scope.venibotSelection;
const choice=chooseOpening(scope,null);
switchForTowers(scope,choice);
const result=runOpening(scope,choice,choice.name==='beast'?playBeast:choice.name==='mech'?playMech:playOG);
if(firstUpdate)greetOpponents(scope);
if(result!=='worker-rush'){defendRaids(scope,choice);return result;}
choice.workerFrom=choice.name;
switchToOG(scope,choice);
return playOG(scope);
function playOG(scope){
// Edit this file, run `node tools/seven-barracks/build.cjs`, then reload the custom CPU.
var SEVEN_CONFIG = {
  commander: {
    firstAttackCastles: 3, launchSupply: 110, relaunchHeadroom: 10, retreatFraction: 0.60, releaseAtHardCap: true,
    counterattackWindow: 45, goldPerSupplyDiscount: 50, maxSupplyDiscount: 35, minCounterCombatSupply: 75,
    priority: {
      expand: ['Worker', 'Archer', 'Catapult'],
      grow: ['Worker', 'Catapult', 'Archer'],
      defend: ['Archer', 'Catapult', 'Worker'],
      attack: ['Catapult', 'Archer', 'Worker']
    }
  },
  forceRaiderOpening: false,
  emergencySecondBarracks: false,
  surplusDefenseBarracks: false,
  expansion: {lowMineGold: 1000, openingMiningBases: 3, sustainedMiningBases: 4},
  threeBaseBarracks: 4, fourBaseBarracks: 5, workersPerMine: 11, maxWorkers: 44, workerPriorityFloor: 9,
  archersPerCatapult: 5, housingLeadSeconds: 32, forgeSupply: 80, secondForgeSupply: 110,
  expansionMinWorkers: [0, 10, 20, 30], expansionMinSeconds: [0, 60, 180, 0],
  attackMinArchers: 16, attackMinCatapults: 3, attackMinSeconds: 300, gatherFraction: 0.7,
  threatRadius: 23, defenseMargin: 1.35, emergencyRatio: 1.25,
  reserveFraction: 0.10, reserveMinArmy: 16, assignmentSeconds: 9,
  retreatSurvival: 0.65, reengageSurvival: 0.82, retreatSeconds: 8,
  scoutStart: 65, scoutFrequency: 40, scoutDangerRadius: 9, scoutDuration: 28, expansionScoutDuration: 90,
  memorySeconds: 40, buildingMemorySeconds: 240,
  buildRetrySeconds: 24, stalledBuildSeconds: 5, placementBudget: 240, buildingGap: 2, rampClearance: 2,
  microMilliseconds: 500, predictionInterval: 3, maxPredictionsPerUpdate: 2,
  predictor: {horizonTicks: 100, stepTicks: 5, maxUnits: 36, lossAversion: 1.3, retreatPenalty: 18},
  debug: false, debugInterval: 10
};

// World/memory: wrappers exist only for this update. Buildings require CURRENT vision,
// since getBuildings() alone also returns previously seen buildings under fog.
function visibleEnemy(u,tick) {
  return !u.isNeutral() &&
    (u.getTypeName()==='Watchtower'?towerInSight(scope,u):scope.canSeeField(u.getX(),u.getY())) &&
    (!u.getEffectiveValue('isInvisible') || u.getValue('isDetectedUntil')>=tick);
}
function observeEnemies(){
  const enemyWrappers = scope.getUnits({enemyOf: me}).filter(u => visibleEnemy(u,Math.round(now*20))).sort(byId);
  const enemyBuildings = scope.getBuildings({enemyOf: me}).filter(u => visibleEnemy(u,Math.round(now*20))).sort(byId);
  return {enemyWrappers,enemyBuildings};
}

// Apply sightings after builder tracking has read the previous positions.
function updateEnemyMemory(visible,sightedBuildings=[]){
  const visibleIDs = {};
  visible.forEach(u => { visibleIDs[u.id] = true; S.memory[u.id] = {...u, uncertainty: 0}; });
  for(const b of sightedBuildings)if(b.getTypeId()==='watchtower')
    S.memory[id(b)].completed=!b.isUnderConstruction();
  Object.keys(S.memory).forEach(key => {
    const m = S.memory[key], age = now-m.seen;
    if (!visibleIDs[key] && ((scope.canSeeField(m.x,m.y) && m.building) || age > (m.building ? C.buildingMemorySeconds : C.memorySeconds))) delete S.memory[key];
    else {
      m.uncertainty = age * m.speed;
      if(!visibleIDs[key] && scope.canSeeField(m.x,m.y)) m.lastPositionCleared=true;
    }
  });
  const memory = Object.values(S.memory).sort((a,b) => a.id-b.id);
  return {memory,visibleIDs};
}

// The public unit wrapper exposes weapon-fire ticks and the current order.
// Latch a visible gun's aim once per launch. Later orders cannot redirect it.
function estimateCatapultImpacts(guns,units,tick,state) {
  state.impacts=state.impacts.filter(s=>s.arrival>tick);
  const friends=new Map(units.map(u=>[id(u),u]));
  state.history=state.history.filter(sample=>tick-sample.tick<=30);
  state.history.push({tick,positions:new Map(units.map(u=>[id(u),pos(u)]))});
  const observations={};
  for (const gun of guns) {
    const key=id(gun), fired=gun.getValue('tickOfLastWeaponFired');
    let aim=null;
    if (gun.getCurrentOrderName()==='Attack Ground') {
      const point=gun.getValue('target');
      if (point?.isField) aim={x:point.px,y:point.py};
    } else {
      const victim=friends.get(gun.getValue('targetUnit')?.id);
      if (victim) aim=pos(victim);
    }
    const previous=state.observations[key];
    observations[key]={tick,fired,aim};
    if (fired<tick-30 || fired>tick || previous?.fired===fired) continue;
    let landing=previous && previous.tick===fired ? previous.aim : aim;
    if (landing && gun.getCurrentOrderName()!=='Attack Ground') {
      const sample=state.history.findLast(s=>s.tick<=fired);
      landing=sample?.positions.get(gun.getValue('targetUnit')?.id) || landing;
    }
    const speed=gun.getEffectiveValue('projectileSpeed');
    if (landing && speed>0 && scope.canSeeField(landing.x,landing.y)) {
      if (fired+20*dist(pos(gun),landing)/speed<=tick) continue;
      state.impacts.push({...landing,radius:gun.getEffectiveValue('aoeRadius'),
        arrival:fired+20*dist(pos(gun),landing)/speed});
    }
  }
  state.observations=observations;
  return state.impacts.map(s=>({...s,ticksToImpact:s.arrival-tick}));
}

// The opening check and the ongoing defence use the same visible groups.
// A passing scout or ordinary miners outside our line must not trigger combat.
function workerRushCentre(local,threatened,wrappers){
  const holding = local.filter(e=>wrappers.get(e.id).getCurrentOrderName()==='Hold Position');
  const rushing = local.filter(e=>['Attack','AMove','Hold Position'].includes(wrappers.get(e.id).getCurrentOrderName()));
  return holding.find(e=>holding.filter(other=>dist(e,other)<=3).length>=3) ||
    rushing.find(e=>threatened.has(e.id) && rushing.filter(other=>dist(e,other)<=3).length>=3);
}

function workersAtForwardHouse(houses){
  return houses.some(h=>visible.filter(e=>e.type==='Worker' && dist(e,pos(h))<9).length>=3);
}

// Called before either faction issues orders. OG will allocate the actual crew.
function openingWorkerRush(){
  if(enemyWrappers.length<3)return false;
  const castles=typed('Castle');
  if(castles.length!==1 || castles[0].isUnderConstruction() || id(castles[0])!==S.startingCastleId)return false;
  const enemies=visible.filter(e=>e.type==='Worker' && !e.flying && e.damage>0);
  if(enemies.length<3)return false;
  if(workersAtForwardHouse(typed('House').filter(h=>dist(pos(h),home)>13)))return true;
  const line=workers.filter(w=>id(w)!==S.scoutId &&
    !['Attack','AMove','Hold Position'].includes(w.getCurrentOrderName())).map(w=>P.snapshot(w,now));
  const threatened=new Set(enemies.filter(e=>line.some(w=>P.edge(e,w)<=5)).map(e=>e.id));
  const local=enemies.filter(e=>dist(e,home)<13 || threatened.has(e.id));
  return !!workerRushCentre(local,threatened,new Map(enemyWrappers.map(w=>[id(w),w])));
}

// Track one miner per intruder on the main side of the opening wall.
// Only visible Workers get target orders. Keep looking at the last sighting
// briefly when a builder rounds the corner into fog.
function pursueMainBuilders(){
  const orders=[];
  planBuilderInterception(orders);
  if(orders.length)scope.traceVenibot?.('intercept',orders.map(item=>id(item.worker)).join(','));
  for(const {name,worker,target} of orders)scope.order(name,[worker],target);
}
function planBuilderInterception(orders){
  const old=S.pursuit;
  if(now>=180 || !byID[S.startingCastleId] ||
     enemyBuildings.some(b=>b.getTypeName()==='Watchtower'&&!b.isUnderConstruction()&&dist(pos(b),home)<36)){
    delete S.pursuit;
    return;
  }
  // Remember identities, never hidden positions. An attack order is a common
  // feint on the way to a tower. Leave new combat groups to Worker defence.
  const known=S.mainBuilders||(S.mainBuilders=new Set());
  const intruders=enemyWrappers.filter(u=>u.getTypeName()==='Worker'&&
    // A diver attacking a Catapult already has a dedicated siege escort.
    !(u.getCurrentOrderName()==='Attack'&&byID[u.getValue('targetUnit')?.id]?.getTypeName()==='Catapult')&&
    (known.has(id(u))||!['Attack','AMove','Hold Position'].includes(u.getCurrentOrderName())));
  if(!old&&!intruders.length)return;
  const previous=new Set(Object.values(old||{}).map(last=>last.worker));
  const wall=buildings.filter(b=>['House','Barracks','Wolves Den','Workshop'].includes(b.getTypeName()))
    .map(b=>dist(pos(b),home)).filter(r=>r>13);
  const radius=wall.length?Math.min(...wall):18;
  // A group can split around the wall and start multiple towers in fog.
  // Stay with each runner through the turn, even after the first pad appears.
  const natural=S.naturalOpening?.castle || S.groundBeast?.wall?.castle ||
    S.towerRush?.site?.castle || scope.venibotSelection?.towerSite?.castle;
  const approach=Math.max(radius,natural?dist(home,natural):26);
  const grouped=intruders.filter(e=>dist(pos(e),home)<approach).length>=2 &&
    intruders.some(e=>dist(pos(e),home)<radius);
  const next={},pool=workers.filter(w=>id(w)!==S.scoutId&&w.getCurrentHP()>40&&
    !/^(Build |Repair)/.test(w.getCurrentOrderName())&&(dist(pos(w),home)<14||previous.has(id(w))));
  for(const e of intruders){
    const q=pos(e),key=id(e),prior=old?.[key];
    const leash=grouped||known.has(key)||S.towerRush?approach:radius;
    if(dist(q,home)>leash)continue;
    known.add(key);
    const w=pool.find(w=>prior?.worker===id(w)&&!usedWorkers[id(w)]) ||
      pool.filter(w=>!usedWorkers[id(w)]&&onWalkableField(w))
        .sort((a,b)=>dist(pos(a),q)-dist(pos(b),q)||byId(a,b))[0];
    if(!w)continue;
    usedWorkers[id(w)]=true;
    // At a distant wall the builder can cross our entire sight radius
    // before the miner arrives. Intercept along its last visible heading.
    const prev=S.memory[key];
    let search=q;
    if(prev&&now-prev.seen<=1.1&&dist(q,home)>20&&dist(q,prev)>1){
      const k=10/dist(q,prev);
      const ahead={x:q.x+k*(q.x-prev.x),y:q.y+k*(q.y-prev.y)};
      if(dist(ahead,home)<dist(q,home))search=reachableFrom(w,ahead.x,ahead.y)||q;
    }
    next[key]={worker:id(w),seen:now,q:search,origin:q};
    if(w.getCurrentOrderName()!=='Attack'||w.getValue('targetUnit')?.id!==key)
      orders.push({name:'Attack',worker:w,target:{unit:e}});
  }
  for(const [key,last] of Object.entries(old||{})){
    const w=byID[last.worker];
    if(intruders.some(e=>id(e)===Number(key))||!w||usedWorkers[last.worker]||now-last.seen>14||!pool.includes(w))continue;
    // The builder may have turned after crossing the wall. Sweep one nearby
    // blind spot on the main side, then release the miner even if still in fog.
    const arrived=dist(pos(w),last.q)<2;
    if(arrived){
      if(last.swept)continue;
      let best,score=Infinity;
      for(let dx=-9;dx<=9;dx+=3)for(let dy=-9;dy<=9;dy+=3){
        const x=Math.round(last.q.x)+dx,y=Math.round(last.q.y)+dy;
        if(x<1||y<1||x>scope.getMapWidth()||y>scope.getMapHeight())continue;
        const p={x,y},gap=dist(p,home),walk=dist(p,last.q);
        if(walk>12||gap>Math.min(radius,dist(last.origin,home)+2)||scope.canSeeField(x,y))continue;
        const value=Math.abs(gap-11)+0.3*walk;
        if(value>=score||!scope.positionIsPathable(x,y)||!scope.isReachable(Math.ceil(w.getX()),Math.ceil(w.getY()),x,y))continue;
        best=p;score=value;
      }
      if(!best)continue;
      last.q=best;
      last.swept=true;
    }
    usedWorkers[last.worker]=true;
    next[key]=last;
    if(w.getCurrentOrderName()!=='Move'||now-last.seen<=1||arrived)orders.push({name:'Move',worker:w,target:last.q});
  }
  if(Object.keys(next).length)S.pursuit=next;
  else delete S.pursuit;
}

function counterattackTrade(state, totals, now, raided, window) {
  if (!totals) return 0;
  if (raided) {
    if (state.lastRaid === undefined || now - state.lastRaid > window)
      state.beforeRaid = state.lastTotals || totals;
    state.lastRaid = now;
  }
  state.lastTotals = totals;
  if (!state.beforeRaid || now - state.lastRaid > window) return 0;
  return (totals.killed - state.beforeRaid.killed) - (totals.lost - state.beforeRaid.lost);
}

// Rules run in precedence order on each strategic update. No engine orders here.
function selectCommanderObjective(previous, facts, policy) {
  if(facts.expansionMission) return {objective:'expand',reason:'escort the builder and secure the expansion'};
  if (previous?.objective === 'attack') {
    const peak = Math.max(previous.peak, facts.combatSupply);
    if (facts.combatSupply > 0 && facts.combatSupply >= peak * policy.retreatFraction)
      return {...previous, peak};
  }
  const liveSupply = facts.combatSupply + facts.workerSupply;
  const noCombatRoom = facts.cap - liveSupply < facts.cheapestCombatSupply;
  const firstReady = facts.castles >= policy.firstAttackCastles &&
    (facts.combatSupply >= policy.launchSupply || (policy.releaseAtHardCap && noCombatRoom));
  const nextReady = liveSupply >= facts.cap - policy.relaunchHeadroom;
  const discount = Math.min(policy.maxSupplyDiscount, Math.floor((facts.tradeLead || 0) / policy.goldPerSupplyDiscount));
  const counter = discount > 0 && !facts.homeThreat && facts.combatSupply >= policy.minCounterCombatSupply &&
    (facts.firstAttackSent ? !nextReady && liveSupply >= facts.cap - policy.relaunchHeadroom - discount :
      !firstReady && facts.castles >= policy.firstAttackCastles && facts.combatSupply >= policy.launchSupply - discount);
  const ready = facts.combatSupply > 0 && (counter || (facts.firstAttackSent ? nextReady : firstReady));
  const release = ready && (counter || facts.firstAttackSent || (policy.releaseAtHardCap && (facts.hardCap || noCombatRoom)));
  if (facts.expansionReady && !release) return {objective: 'expand', reason: 'secure the next mining base'};
  if (facts.missingMiners && !release) return {objective: 'grow', reason: 'understaffed mine'};
  if (!facts.firstAttackSent && facts.castles < policy.firstAttackCastles)
    return {objective: 'defend', reason: 'opening'};
  if (!ready || previous?.objective === 'attack') return {objective: 'defend', reason: 'rebuilding army'};
  const reason = counter ? 'won defensive trade' : facts.firstAttackSent ? 'near full live supply' : noCombatRoom ? 'no combat supply space' : 'army ready';
  return {objective: 'attack', reason, peak: facts.combatSupply, advancing: false};
}

// Pure bounded local model. Inputs and outputs are value records, never game objects.
function createSevenPredictor() {
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const edge = (a, b) => Math.max(0, distance(a, b) - a.radius - b.radius);
  const power = u => Math.sqrt(Math.max(0, u.hp * u.damage * 20 / Math.max(1, u.cooldown))) * (u.range > 2 ? 1.1 : 1);
  function snapshot(u, now) {
    const val = k => u.getEffectiveValue(k);
    const type = u.getTypeName();
    const lifesteal = val('lifesteal');
    const bonusTags = u.getFieldValue('dmgModifierAttributes') || [];
    const snakeAirBonus = type === 'Snake' && bonusTags.length === 1 && bonusTags[0] === 'isFlying' &&
      (u.getFieldValue('dmgModifierMultiplier') || [])[0] === 1 &&
      (u.getFieldValue('dmgModifierAddition') || [])[0] === -1.5;
    const lastHit = u.getValue('lastAttackingTick');
    return {
      id: u.getUnitID(), type, x: u.getX(), y: u.getY(), hp: u.getCurrentHP(),
      targetId: u.getValue('targetUnit')?.id,
      airDamageBonus: snakeAirBonus ? u.getFieldValue('dmgModifierAddition')[0] : 0,
      maxHP: val('hp'), regeneration: val('hpRegenerationRate'), lifesteal, damage: val('dmg'), armor: val('armor'), penetration: val('armorPenetration') || 0,
      damageFloor: val('dmgCap') || 1, radius: val('radius') || 0.5,
      range: val('range'), minRange: val('minRange') || 0, speed: (val('movementSpeed') || 0) * 20,
      cooldown: val('weaponCooldown') || 20, delay: val('weaponDelay') || 0,
      windup: lastHit >= Math.round(now * 20) - 1 ? u.getValue('hitCycle') || 0 : 0,
      ready: Math.max(0, (u.getValue('tickOfLastWeaponFired') ?? -999) + (val('weaponCooldown') || 20) - now * 20),
      projectileSpeed: val('projectileSpeed') || 0, splash: val('aoeRadius') || 0,
      seeking: !!val('isHeatSeeking'), friendlyFire: !!val('hitsFriendly'),
      flying: !!val('isFlying'), ground: !!val('canAttackGround'), air: !!val('canAttackFlying'),
      building: !!u.getFieldValue('isBuilding'), cost: val('cost') || 50,
      supported: ['Worker', 'Soldier', 'Archer', 'Wolf', 'Snake', 'Catapult', 'Watchtower', 'Watchtower (detection)', 'Castle', 'House', 'Barracks', 'Workshop', 'Forge'].indexOf(type) >= 0 &&
        (!bonusTags.length || snakeAirBonus) && !val('bouncePower') &&
        !(u.getValue('shields') || []).length && !(u.getValue('modifiers') || []).length && !(u.getFieldValue('modifiers') || []).length &&
        !val('isInvincible') && !val('hitscan') && (!lifesteal || (type === 'Wolf' && lifesteal === 0.01)) && !val('percDmg') && !val('attackConeAngle'),
      seen: now
    };
  }
  // Shared targeting policy: damage dealers first; catapults favour dense ground targets,
  // and reject shots whose impact area currently contains friendlies.
  function target(a, enemies, friends, gapBetween=edge, layout) {
    let best = null, bestScore = -Infinity;
    for (const b of enemies) {
      if (b.hp <= 0 || (b.flying ? !a.air : !a.ground)) continue;
      const d = gapBetween(a, b);
      if (a.minRange && d < a.minRange) continue;
      let score = (b.damage > 0 ? 40 : 0) - d * 3 - b.hp / Math.max(b.maxHP, 1);
      if (a.splash) {
        const hits=layout ? splashAt(a,b,enemies,friends,layout) : splashCount(a,b,enemies,friends);
        if (hits<0) continue;
        score += hits * 12;
      }
      if (d <= a.range) score += 25;
      if (score > bestScore || (score === bestScore && b.id < best.id)) { best = b; bestScore = score; }
    }
    return best;
  }
  function splashCount(a,b,enemies,friends) {
    if (a.friendlyFire) {
      for (const f of friends) if (f.hp>0 && withinRadius(f,b,a.splash+f.radius+0.35)) return -1;
    }
    let hits=0;
    for (const e of enemies) if (e.hp>0 && withinRadius(e,b,a.splash+e.radius)) hits++;
    return hits;
  }
  function splashAt(a,b,enemies,friends,layout) {
    const cache=b.splashCache || (b.splashCache={});
    if (a.friendlyFire) {
      const version=Math.max(b.moved,layout.side[1-b.side]);
      if (cache.friendVersion!==version || cache.friendRadius!==a.splash || cache.friends!==friends) {
        cache.friendVersion=version; cache.friendRadius=a.splash; cache.friends=friends;
        cache.blocked=false;
        for (let i=0;i<friends.length;i++) {
          const f=friends[i];
          if (f.hp>0 && withinRadius(f,b,a.splash+f.radius+0.35)) { cache.blocked=true; break; }
        }
      }
      if (cache.blocked) return -1;
    }
    const version=layout.side[b.side];
    if (cache.enemyVersion!==version || cache.enemyRadius!==a.splash || cache.enemies!==enemies) {
      cache.enemyVersion=version; cache.enemyRadius=a.splash; cache.enemies=enemies;
      let hits=0;
      for(let i=0;i<enemies.length;i++) {
        const e=enemies[i];
        if(e.hp>0 && withinRadius(e,b,a.splash+e.radius)) hits++;
      }
      cache.hits=hits;
    }
    return cache.hits;
  }
  // Reject by bounding box first. Use the original distance comparison near
  // the circle's boundary, where rounded squared distances can disagree.
  function withinRadius(a, b, radius) {
    const x = a.x - b.x, y = a.y - b.y;
    if (Math.abs(x) > radius || Math.abs(y) > radius) return false;
    const squared = x*x + y*y, limit = radius*radius;
    if (!Number.isFinite(limit) || Math.abs(squared-limit) <= 1e-12 * Math.max(1, limit)) return distance(a,b) <= radius;
    return squared < limit;
  }
  function canFireWhileRegrouping(a,foe,tick,enemies) {
    if (!foe || edge(a,foe)>a.range || a.ready-tick>a.delay) return false;
    // An Attack order can stand until the next one-second defense update.
    // Price the volley already aimed at this Archer over that commitment.
    const commitment=Math.max(20,a.delay);
    let incoming=0;
    for(const e of enemies) {
      if(e.hp<=0 || (e.lock?.id ?? e.guardTarget ?? e.targetId)!==a.id ||
          e.ready-tick>commitment || edge(e,a)>e.range+e.speed*commitment/20) continue;
      incoming+=Math.max(e.damageFloor,e.damage-Math.max(0,a.armor-e.penetration));
    }
    return incoming<a.hp;
  }
  // The forecast reads and mutates these fields for every simulated combat step.
  // Guards, miners and buildings arrive with different optional fields. Give the
  // simulation one layout so the hot targeting loop can read them all directly.
  function combatant(u, side) {
    return {
      side, id:u.id, type:u.type, x:u.x, y:u.y, hp:u.hp, maxHP:u.maxHP,
      radius:u.radius, speed:u.speed, flying:u.flying, building:u.building,
      damage:u.damage, air:u.air, ground:u.ground, range:u.range, minRange:u.minRange,
      splash:u.splash, friendlyFire:u.friendlyFire, projectileSpeed:u.projectileSpeed,
      seeking:u.seeking, armor:u.armor, penetration:u.penetration, damageFloor:u.damageFloor,
      airDamageBonus:u.airDamageBonus, lifesteal:u.lifesteal, regeneration:u.regeneration,
      cooldown:u.cooldown, ready:u.ready, delay:u.delay, windup:u.windup || 0, lock:u.lock,
      cost:u.cost, targetId:u.targetId, guardTarget:u.guardTarget, protectedAsset:u.protectedAsset,
      regroupPoint:u.regroupPoint, kiteToScreen:u.kiteToScreen, escapePoint:u.escapePoint,
      workerRole:u.workerRole, workSite:u.workSite, defendWorkSite:u.defendWorkSite,
      lastTarget:null, index:0, moved:0, splashCache:null
    };
  }
  function survivesEveryShot(building, own, enemy, config) {
    if (!building.building || !building.protectedAsset) return true;
    if (!(building.hp>0) || building.regeneration<0 || building.lifesteal<0 ||
        building.regroupPoint || building.escapePoint) return false;
    function damageCeiling(attacker) {
      if (!(attacker.damage>0)) return 0;
      const remaining=config.horizonTicks-Math.max(0,attacker.ready);
      const interval=Math.max(config.stepTicks,attacker.cooldown);
      const shots=Math.max(0,1+Math.floor(remaining/interval+1e-9));
      const base=attacker.damage+(building.flying ? attacker.airDamageBonus || 0 : 0);
      const hit=Math.max(0,base-Math.max(0,building.armor-attacker.penetration),attacker.damageFloor);
      return shots*hit;
    }
    let damage=0;
    for (const attacker of enemy) damage+=damageCeiling(attacker);
    // A non-seeking friendly splash shot is rejected at launch if its
    // impact circle contains a stationary friendly building. Forced targets
    // and seeking projectiles can bypass that guarantee.
    for (const attacker of own) {
      if (attacker.guardTarget || attacker.lock || (attacker.splash && attacker.friendlyFire && attacker.seeking)) {
        damage+=damageCeiling(attacker);
      }
    }
    return Math.min(building.hp,building.maxHP)>damage+1e-7*Math.max(1,damage);
  }
  function simulate(own, enemy, behavior, support, config, terrain, options) {
    const buildingLossOnly=options?.buildingLossOnly, canImprove=options?.canImprove;
    if (buildingLossOnly && own.every(b=>survivesEveryShot(b,own,enemy,config))) return {lostBuilding:false};
    const all = own.map(u => combatant(u, 0)).concat(enemy.map(u => combatant(u, 1)));
    const count=all.length;
    // The planner uses small local fights. Avoid quadratic storage if another
    // caller supplies an unbounded custom roster.
    const cacheSize=count<=64 ? count*count : 0;
    const gaps=new Float64Array(cacheSize), stamps=new Uint32Array(cacheSize);
    const layout={version:1,side:[1,1]};
    for (let i=0;i<count;i++) { all[i].index=i; all[i].moved=layout.version; }
    function cachedGap(a,b) {
      const pair=a.index*count+b.index, stamp=Math.max(a.moved,b.moved);
      if (stamps[pair]!==stamp) {
        const gap=edge(a,b);
        gaps[pair]=gap;
        stamps[pair]=stamp;
      }
      return gaps[pair];
    }
    const gapBetween=cacheSize ? cachedGap : edge;
    const initial = [0, 0];
    all.forEach(u => { initial[u.side] += u.cost * u.hp / u.maxHP; });
    const shots = [];
    let interactions = 0, blocked = false, workerSeconds = 0;
    const dt = config.stepTicks / 20;
    const move = (u, p) => {
      const d = distance(u, p), step = Math.min(d, u.speed * dt);
      if (!d) return;
      const x = u.x + (p.x - u.x) / d * step, y = u.y + (p.y - u.y) / d * step;
      if (!u.flying && terrain && !terrain(u.x, u.y, x, y)) { blocked = true; return; }
      if(x!==u.x || y!==u.y) u.moved=layout.side[u.side]=++layout.version;
      u.x = x;
      u.y = y;
    };
    const hurt = (u, a) => {
      const baseDamage = a.damage + (u.flying ? a.airDamageBonus || 0 : 0);
      const damage = Math.max(baseDamage - Math.max(0, u.armor - a.penetration), a.damageFloor);
      if (a.lifesteal && a.hp > 0) a.hp = Math.min(a.maxHP, a.hp + damage * a.lifesteal);
      const wasAlive=u.hp>0;
      u.hp = Math.max(0, u.hp - damage);
      if (wasAlive!==(u.hp>0)) layout.side[u.side]=++layout.version;
      if (buildingLossOnly && u.hp <= 0 && u.side === 0 && u.building && u.protectedAsset) buildingLost = true;
    };
    let buildingLost = buildingLossOnly && all.some(u => u.hp <= 0 && u.side === 0 && u.building && u.protectedAsset);
    const sides = [[], []], workers = [], structures = [];
    // Bound the best score this forecast can still achieve. Give it every
    // enemy kill, no further friendly damage or time off gold, and full
    // recovery for any survivor that can heal. Deaths cannot be reversed.
    function optimisticOutcome() {
      let value=0, guardLoss=0, lostBuilding=false;
      const deadWorkers=[];
      for (let i=0;i<own.length;i++) {
        const u=all[i];
        if (u.hp>0) {
          const hp=u.regeneration>0 || u.lifesteal>0 ? Math.max(u.maxHP,u.hp) : u.hp;
          value+=u.cost*hp/u.maxHP;
        } else {
          if(u.type==='Worker') deadWorkers.push(u.id);
          if(!u.building && u.type!=='Worker') guardLoss+=u.cost;
          if(u.building && u.protectedAsset) lostBuilding=true;
        }
      }
      return {losses:[initial[0]-value,initial[1]],guardLoss,lostBuilding,deadWorkers,
        workerSeconds,alive:[0,0],archerDamage:0};
    }
    const bounded=canImprove && all.every(u=>u.cost>=0 && u.hp>=0 && u.maxHP>0 &&
      u.damageFloor>=0 && !(u.regeneration<0 || u.lifesteal<0));
    for (let tick = 0; tick < config.horizonTicks; tick += config.stepTicks) {
      if (bounded && tick%40===0 && !canImprove(optimisticOutcome())) return null;
      let pending=0;
      for (let i=0;i<shots.length;i++) {
        const shot=shots[i];
        if (shot.at > tick) { shots[pending++]=shot; continue; }
        if (shot.a.splash) {
          const point = shot.a.seeking ? shot.target : shot.point;
          for (const u of all) {
            interactions++;
            if (u.hp > 0 && (u.side !== shot.a.side || shot.a.friendlyFire) && !u.flying && distance(u, point) <= shot.a.splash + u.radius) hurt(u, shot.a);
          }
        } else if (shot.target.hp > 0) hurt(shot.target, shot.a);
      }
      shots.length=pending;
      if (buildingLost) return {lostBuilding:true};
      let friendlyCount=0, enemyCount=0;
      for (let i=0;i<all.length;i++) {
        const u=all[i];
        if (u.hp>0) {
          if (u.side===0) sides[0][friendlyCount++]=u;
          else sides[1][enemyCount++]=u;
        }
      }
      sides[0].length=friendlyCount;
      sides[1].length=enemyCount;
      let raidTargets = sides[0];
      if (config.protectAssets) {
        if (!sides[1].length && !shots.length) break;
        if (!config.workerPlans || config.prioritiseBuildings) {
          workers.length = structures.length = 0;
          for (const u of sides[0]) {
            if (u.type === 'Worker') workers.push(u);
            if (u.protectedAsset) structures.push(u);
          }
          const assets = config.prioritiseBuildings && structures.length ? structures : workers.length ? workers : structures;
          if (assets.length) raidTargets = assets;
        }
      }
      for (const u of all) {
        if (u.hp <= 0) continue;
        if (u.regeneration || u.hp>u.maxHP) u.hp = Math.min(u.maxHP, u.hp + (u.regeneration || 0) * config.stepTicks);
        if (u.hp<=0) layout.side[u.side]=++layout.version;
        if (u.workerRole && u.workerRole!=='mine') workerSeconds+=dt;
        if (u.regroupPoint) {
          if(distance(u,u.regroupPoint)>0.75){
            const shot=u.kiteToScreen && u.ready-tick<=u.delay && target(u,sides[1],sides[0],gapBetween,layout);
            if(!canFireWhileRegrouping(u,shot,tick,sides[1])){
              move(u,u.regroupPoint); u.windup=0; u.lock=null;
              continue;
            }
            if (options?.compareRegroup) options.firedWhileRegrouping=true;
          }
          else u.regroupPoint=null;
        }
        if (u.escapePoint) {
          move(u,u.escapePoint);
          u.windup=0; u.lock=null;
          continue;
        }
        if (u.workerRole==='mine' || (config.protectAssets && u.damage <= 0)) continue;
        if (u.side === 0 && behavior === 'retreat' && !u.building) { move(u, support); u.windup = 0; u.lock = null; continue; }
        interactions += sides[1-u.side].length;
        const opponents = u.side === 1 ? raidTargets : sides[1];
        // A ranged unit winding up neither moves nor locks if its chosen foe
        // is in range. An in-range damage dealer earns the maximum target
        // priority and a 25-point range bonus; HP can cost it at most one.
        // Thus every out-of-range foe loses, regardless of which in-range
        // foe would win. Recheck the exact choice when the weapon can fire.
        const last=u.lastTarget;
        if (last && !u.guardTarget && !u.lock && !u.defendWorkSite &&
            u.damage>0 && u.range>=1 && (tick<u.ready || u.windup<u.delay) &&
            last.hp>0 && last.damage>0 && last.hp<=last.maxHP && opponents.includes(last)) {
          const gap=gapBetween(u,last);
          // One extra splash victim is worth 12 points, still less than the
          // range bonus. A negative hit count means the shot risks friendly fire.
          if (gap>=u.minRange && gap<=u.range && (!u.splash ||
              splashAt(u,last,opponents,sides[u.side],layout)>=Math.max(0,opponents.length-1))) {
            u.windup+=config.stepTicks;
            continue;
          }
        }
        let t = u.guardTarget && sides[0].find(a=>a.id===u.guardTarget);
        if (!t) t = u.lock && u.lock.hp > 0 ? u.lock : target(u, opponents, sides[u.side],gapBetween,layout);
        u.lastTarget=t;
        // A melee attacker approaching a guard meets a Worker already in its path.
        if (config.workerPlans && u.side===1 && t && t.type!=='Worker' && !t.building && u.range<1 && !u.lock && (!u.guardTarget || config.castleScreen)) {
          const length=distance(u,t);
          if(length>0) for(const w of sides[0]) {
            if(w.workerRole!=='fight' || edge(u,w)>u.range+u.speed*dt) continue;
            const along=((w.x-u.x)*(t.x-u.x)+(w.y-u.y)*(t.y-u.y))/length;
            const across=Math.abs((w.x-u.x)*(t.y-u.y)-(w.y-u.y)*(t.x-u.x))/length;
            if(along>0 && along<length && across<u.radius+w.radius) {t=w;break;}
          }
        }
        if (!t || u.damage <= 0) continue;
        const d = all[t.index]===t ? gapBetween(u,t) : edge(u,t);
        // Miners join when the raid reaches their work area; they do not
        // accompany a pursuing guard across the map.
        if(u.defendWorkSite && edge(u.defendWorkSite,t)>u.range+3) continue;
        const inRange = d <= u.range && d >= u.minRange;
        if (inRange || u.lock === t) {
          if (inRange && u.range < 1 && tick >= u.ready - u.delay) u.lock = t;
          if (tick >= u.ready && u.windup >= u.delay) {
            if (u.range < 1) hurt(t, u);
            else shots.push({a: u, target: t, point: u.splash && !u.seeking ? {x: t.x, y: t.y} : null, at: tick + Math.max(config.stepTicks, u.projectileSpeed ? distance(u, t) / u.projectileSpeed * 20 : 0)});
            u.lock = null;
            u.ready = tick + u.cooldown;
          }
          u.windup += config.stepTicks;
        } else {
          u.windup = 0;
          if (!u.building && (u.side === 1 || behavior === 'approach')) move(u, t);
        }
      }
    }
    if (buildingLossOnly) return {lostBuilding:buildingLost || all.some(u => u.side === 0 && u.protectedAsset && u.building && u.hp <= 0)};
    const value = [0, 0], alive = [0, 0];
    for(const u of all) {
      if(u.hp>0 && u.workSite && u.workerRole!=='mine' && u.speed>0) workerSeconds+=distance(u,u.workSite)/u.speed;
    }
    all.forEach(u => { value[u.side] += u.cost * u.hp / u.maxHP; if (u.hp > 0) alive[u.side]++; });
    const losses = initial.map((v, i) => v - value[i]);
    const position = all.filter(u => u.side === 0 && u.hp > 0 && !u.building).reduce((v, u) => v + distance(u, support), 0) / Math.max(1, alive[0]);
    const casualties = config.protectAssets ? {guardLoss:all.reduce((loss,u)=>loss+(u.side===0 && u.hp<=0 && !u.building && u.type!=='Worker'?u.cost:0),0),
      archerDamage:own.reduce((loss,u,i)=>loss+(u.type==='Archer'?Math.max(0,u.hp-all[i].hp)*u.cost/u.maxHP:0),0),
      enemyDeathsValue:all.reduce((loss,u)=>loss+(u.side===1 && u.hp<=0?u.cost:0),0),
      deadWorkers:all.filter(u=>u.side===0 && u.type==='Worker' && u.hp<=0).map(u=>u.id),
      lostBuilding:all.some(u=>u.side===0 && u.protectedAsset && u.building && u.hp<=0)} : {};
    return {behavior, losses, alive, blocked, workerSeconds, ...casualties, survival: initial[0] ? value[0] / initial[0] : 0, position,
      score: losses[1] - losses[0] * config.lossAversion - (behavior === 'retreat' ? config.retreatPenalty : 0), interactions};
  }
  function evaluate(own, enemy, support, config, terrainSafe, terrain) {
    const unsupported=own.slice(0,config.maxUnits).concat(enemy.slice(0,Math.max(0,config.maxUnits-own.length))).filter(u=>!u.supported);
    const terrainEstimate = terrain && own.length+enemy.length<=config.maxUnits && enemy.some(u => u.type === 'Wolf');
    if ((!terrainSafe && !terrainEstimate) || own.length + enemy.length > config.maxUnits || unsupported.length) {
      return {trusted: false, reason: 'terrain, unsupported mechanics or unit budget', outcomes: [], choice: 'hold',
        rejectedFor:{terrain:!terrainSafe,entities:own.length+enemy.length,overBudget:own.length+enemy.length>config.maxUnits,
          sampledUnsupportedTypes:[...new Set(unsupported.map(u=>u.type))].sort()}};
    }
    const outcomes = ['hold', 'approach', 'retreat'].map(b => simulate(own, enemy, b, support, config, terrainEstimate ? terrain : null));
    if (terrainEstimate && (!terrainSafe || outcomes.some(o=>o.blocked))) return {trusted:false,actionReliable:false,choice:'hold',outcomes,
      reason:'terrain limits pursuit and escape; conditional losses only',
      rejectedFor:{terrain:true,entities:own.length+enemy.length,overBudget:false,sampledUnsupportedTypes:[]}};
    const ranked = outcomes.slice().sort((a,b) => b.score-a.score || ['hold','approach','retreat'].indexOf(a.behavior)-['hold','approach','retreat'].indexOf(b.behavior));
    const closePursuit=own.some(a=>a.minRange>0 && enemy.some(e=>!e.building&&e.damage>0&&e.speed>=a.speed&&edge(a,e)<a.minRange+1));
    const uncertainImpact=own.some(a=>a.splash>0&&!a.seeking&&a.projectileSpeed>0&&enemy.some(e=>
      !e.building&&edge(a,e)<=a.range+2 && e.speed*distance(a,e)/a.projectileSpeed>a.splash+e.radius));
    const tower=enemy.some(e=>e.building&&e.damage>0);
    const choice=ranked[0].behavior;
    const screen = enemy.some(e=>e.type==='Wolf') && own.some(u=>u.type==='Worker') && own.some(u=>u.range>2);
    // A single Archer hit on another Archer is six gold-equivalent HP. Differences
    // inside that resolution cannot distinguish orders for these short ranged fights.
    const rangedContact=own.concat(enemy).some(u=>u.type==='Snake');
    const indistinguishable=rangedContact && ranked[0].score-ranked[1].score<=6;
    const uncertain=indistinguishable || screen || (choice==='retreat'?closePursuit:uncertainImpact);
    return {trusted:true,actionReliable:!uncertain,reason:uncertain?
      (indistinguishable?'leading forecasts within one Archer hit':screen?'Worker contact and screening depend on collision':closePursuit&&choice==='retreat'?'close pursuit limits escape forecast':tower?'splash movement near tower support':'mobile targets can leave fixed splash'):
      'bounded local damage / survival forecast',outcomes,choice};
  }
  function contactTerrainSafe(scope,center,enemies) {
    const height=(x,y)=>scope.getHeightLevel(Math.ceil(x),Math.ceil(y));
    const level=height(center.x,center.y);
    return enemies.every(e=>height(e.x,e.y)===level && [0.25,0.5,0.75].every(t=>{
      const x=Math.ceil(center.x+(e.x-center.x)*t), y=Math.ceil(center.y+(e.y-center.y)*t);
      return scope.positionIsPathable(x,y) && scope.getHeightLevel(x,y)===level;
    }));
  }
  // Bounded steps are smaller than a tile for the standard ground roster. Sample both
  // corner cells to avoid walking through a diagonally blocked gap.
  function groundSteps(scope) {
    const tiles = new Map();
    function tile(x,y) {
      x=Math.ceil(x); y=Math.ceil(y);
      const key=x+','+y;
      if (!tiles.has(key)) tiles.set(key, scope.positionIsPathable(x,y) ? scope.getHeightLevel(x,y) : null);
      return tiles.get(key);
    }
    return (x,y,nx,ny) => {
      const h=tile(x,y);
      return Math.abs(nx-x)<=1 && Math.abs(ny-y)<=1 && h!==null && Number.isInteger(h) && tile(nx,ny)===h && tile(x,ny)===h && tile(nx,y)===h;
    };
  }
  return {contactTerrainSafe, groundSteps, snapshot, target, simulate, evaluate, power, distance, edge, canFireWhileRegrouping};
}

// Scope uses one-based tiles. A diagonal requires both orthogonal steps,
// so cardinal flood fill preserves the same ground connectivity.
function perimeter(x,y,w,h,visit){
  for(let i=x;i<x+w;i++){visit(i,y-1);visit(i,y+h);}
  for(let j=y;j<y+h;j++){visit(x-1,j);visit(x+w,j);}
}

function keepsPassage(q,type){
  const w=scope.getTypeFieldValue(type,'sizeX')||scope.getTypeFieldValue(type,'size');
  const h=scope.getTypeFieldValue(type,'sizeY')||w;
  const {x,y}=q;
  const stride=(scope.seven?.mapIntel?.width ?? scope.getMapWidth())+2;
  const edges=new Set();
  perimeter(x,y,w,h,(i,j)=>{
    if(scope.positionIsPathable(i,j))edges.add(j*stride+i);
  });
  if(!edges.size)return false;
  // Keep a local route around the proposed footprint. A distant detour
  // outside the base is a poor substitute for an open exit.
  const queue=[edges.values().next().value],seen=new Set(queue);
  for(let k=0;k<queue.length;k++){
    const p=queue[k];
    edges.delete(p);
    if(!edges.size)return true;
    for(const n of [p-1,p+1,p-stride,p+stride]){
      if(seen.has(n))continue;
      seen.add(n);
      const i=n%stride,j=Math.floor(n/stride);
      if(i<x-8||i>=x+w+8||j<y-8||j>=y+h+8)continue;
      if(i>=x&&i<x+w&&j>=y&&j<y+h)continue;
      if(scope.positionIsPathable(i,j))queue.push(n);
    }
  }
  return false;
}

// Only clear an observed destructible obstruction joining the two areas.
// Never select a resource, friendly structure or unrelated neutral.
let neutralGates;
function neutralBetween(u,point){
  const from=scope.getAreaCode(Math.ceil(u.getX()),Math.ceil(u.getY()));
  const x=Math.ceil(point.x),y=Math.ceil(point.y);
  if(from<0 || scope.getAreaCode(x,y)===from)return;
  if(!neutralGates){
    neutralGates=[];
    for(const b of scope.getBuildings()){
      if(!b.isNeutral() || b.getTypeName()==='Goldmine' || b.getFieldValue('startGold') ||
        !scope.canSeeField(b.getX(),b.getY()) || !b.getValue('isAlive') ||
        b.getEffectiveValue('isInvincible'))continue;
      const p=b.getBuildPosition(),w=b.getFieldValue('sizeX')||b.getFieldValue('size');
      const areas=new Set();
      perimeter(p.x,p.y,w,b.getFieldValue('sizeY')||w,(i,j)=>{
        const a=scope.getAreaCode(i,j);
        if(a>=0)areas.add(a);
      });
      if(areas.size>1)neutralGates.push({b,areas});
    }
  }
  if(!neutralGates.length)return;
  // Orders often aim at the center of a Castle. Use its nearest approach.
  let to=scope.getAreaCode(x,y),best=Infinity;
  if(to<0){
    for(let i=x-4;i<=x+4;i++)for(let j=y-4;j<=y+4;j++){
      const a=scope.getAreaCode(i,j),d=(i-x)**2+(j-y)**2;
      if(a>=0 && (d<best || d===best && a===from)){best=d;to=a;}
    }
  }
  if(to<0 || to===from)return;
  return neutralGates.filter(g=>g.areas.has(from)&&g.areas.has(to)).map(g=>g.b)
    .sort((a,b)=>dist(pos(a),pos(u))-dist(pos(b),pos(u))||byId(a,b))[0];
}

function move(u, point, command) {
  if(command==='AMove' && u.getTypeName()!=='Worker' && !u.getFieldValue('isFlying') && u.getEffectiveValue('canAttackGround')){
    const gate=neutralBetween(u,point);
    if(gate){
      order('Attack',[u],{unit:gate},3);
      S.lastGate={time:now,id:id(gate),type:gate.getTypeName()};
      return;
    }
  }
  const p = reachableFrom(u,point.x,point.y);
  if (p) order(command || 'Move',[u],p,3);
}

// Reserve each opponent's main and first expansion even after its mine runs dry.
// Use public starts and terrain only. Attack and reconnaissance still see every mine.
function enemyOpeningMines(scope,starts,home,sites,worker,distance) {
  const blocked=new Set();
  for(const start of starts) {
    const near=sites.filter(p=>distance(p,start)<distance(p,home))
      .sort((a,b)=>distance(a,start)-distance(b,start)||a.id-b.id);
    const choices=near.filter(p=>distance(p,start)>=14);
    for(const p of near)if(distance(p,start)<14)blocked.add(p.id);
    if(!choices.length)continue;
    // Start markers and mines are occupied. Route between nearby walkable tiles.
    const from=worker && scope.getClosestReachableField(Math.ceil(worker.getX()),Math.ceil(worker.getY()),start.x,start.y);
    let best=null,cost=Infinity;
    if(from && distance(from,start)<8)for(const p of choices) {
      if(distance(from,p)>cost+5)continue;
      const to=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
      if(!to||distance(to,p)>=4)continue;
      const walk=scope.getGroundDistance(from.x,from.y,to.x,to.y);
      if(walk>=0 && (walk<cost || (walk===cost && p.id<best.id))){best=p;cost=walk;}
    }
    blocked.add((best||choices[0]).id);
  }
  return blocked;
}
function expansionExclusions() {
  const key=enemyStarts.map(p=>p.x+','+p.y).join(';')+'|'+mines.map(m=>[id(m),m.getX(),m.getY()].join(',')).join(';');
  if(S.expansionLimits?.key===key)return S.expansionLimits.blocked;
  const worker=workers.find(onWalkableField);
  const blocked=enemyOpeningMines(scope,enemyStarts,start,mines.map(m=>({...pos(m),id:id(m)})),worker,dist);
  if(worker)S.expansionLimits={key,blocked};
  return blocked;
}

// Reserve defenders only after actual armed air contact. Use native capabilities,
// since a Mech role can also represent a transport.
function patrolAirRaid(candidates, eligible, assign){
  if(visible.some(e=>e.flying && e.type!=='Bird' && e.type!=='Airship' && e.ground && e.damage>0 &&
    bases.some(b=>b.finished && dist(e,b)<22))) S.lastAirRaid=now;
  if(!(now-S.lastAirRaid<120) || candidates.length<10)return;
  const lines=bases.filter(b=>b.finished && workers.some(w=>dist(pos(w),b)<9));
  const remaining=candidates.filter(u=>eligible(u) && u.getEffectiveValue('canAttackFlying'));
  for(const site of lines.slice(0,Math.floor(candidates.length/4))){
    const name='patrol:'+site.id;
    const guard=remaining.filter(u=>dist(pos(u),site)<32).sort((a,b)=>
      Number(S.assignment[id(b)]===name)-Number(S.assignment[id(a)]===name) ||
      dist(pos(a),site)-dist(pos(b),site)||byId(a,b))[0];
    if(!guard)continue;
    remaining.splice(remaining.indexOf(guard),1);
    assign(guard,site,name);
  }
}

function sevenHandleChat(messages, objective, makeReports) {
  const prefix = 'Venibot P' + me + ' ';
  const announce = () => scope.chatMsg(prefix + 'commander objective set to ' + objective);
  if (S.chatDebug && S.chatObjective !== objective) announce();
  S.chatObjective = objective;
  let reports;
  for (const {text} of messages) {
    const command = text.trim().toLowerCase();
    if (command === 'venibot debug') {
      S.chatDebug = !S.chatDebug;
      scope.chatMsg('Venibot commander debug ' + (S.chatDebug ? 'on' : 'off'));
      if (S.chatDebug) announce();
    } else {
      const match = /^venibot (why|mines|army|spending)$/.exec(command);
      if (!match) continue;
      if (!reports) reports = makeReports();
      for (const line of reports[match[1]]) scope.chatMsg(prefix + match[1] + ': ' + line);
    }
  }
}

function sevenMineReport(minerCounts, goal) {
  const lines=[];
  const seen=new Set();
  for(const base of bases) {
    const mine=base.mine || safeBases.find(b=>b.id===base.id)?.mine ||
      mines.find(m=>dist(base,pos(m))<14 && S.surveyedMines[id(m)]?.gold===0);
    if(!mine || seen.has(id(mine))) continue;
    seen.add(id(mine));
    const gold=S.surveyedMines[id(mine)]?.gold;
    const miners=minerCounts[id(mine)] || 0;
    lines.push('Mine '+mine.getX()+', '+mine.getY()+' — '+(gold===undefined?'gold unknown':gold+' gold')+
      ', '+miners+' assigned miners'+(base.finished?'':' (Castle under construction)'));
  }
  if(!lines.length) lines.push('No active mining line.');
  if(S.pending.Castle) lines.push('Castle ordered at '+S.pending.Castle.x+', '+S.pending.Castle.y+'.');
  else if(goal && !bases.some(b=>!b.finished))
    lines.push('Seeking a mining base. '+healthyMines.size+'/'+miningGoal+' productive mines.');
  return lines;
}

function sevenSpendingReport(priority) {
  const lines=[scope.getGold()+' gold. '+Math.max(0,budget-reserved)+' spendable after orders and reservations.'];
  if(purchases.length) lines.push('Ordered this update: '+purchases.join(', ')+'.');
  if(blocking) lines.push('Build plan: '+blocking+'.');
  if(productionBlock) lines.push(productionBlock);
  else if(!purchases.length) {
    const queues=buildings.filter(b=>!b.isUnderConstruction()).map(b=>b.getUnitTypeNameInProductionQueAt(1)).filter(Boolean);
    if(queues.length) lines.push('In production: '+queues.join(', ')+'.');
    lines.push('Priority order: '+priority.join(' > ')+'.');
  }
  return lines;
}

function sevenCommanderReports() {
  const wave=S.commander;
  let why;
  if(wave.objective==='grow') why='Assign '+missingMiners+' more '+(missingMiners===1?'miner':'miners')+' to reach '+C.workersPerMine+' per mine.';
  else if(wave.objective==='expand') why=S.pending.Castle?'Castle builder en route.':'Survey the next mine and reserve '+cost('Castle')+' gold for its Castle.';
  else if(wave.objective==='attack') why=wave.reason+'. Wave has '+combatSupply+' combat supply. Regroup below '+Math.ceil(wave.peak*C.commander.retreatFraction)+'.';
  else if(wave.reason==='opening') why=done('Castle').length+'/'+C.commander.firstAttackCastles+' finished Castles for the first push.';
  else if(S.firstAttackAt===undefined) why=combatSupply+'/'+C.commander.launchSupply+' live combat supply for the first push.';
  else why=(combatSupply+workers.length*scope.getTypeFieldValue('worker','supply'))+'/'+(cap-C.commander.relaunchHeadroom)+' live supply to launch again.';
  const groups={};
  for(const role of Object.values(S.assignment)) {
    const label=role.startsWith('defend:')?'defending':role;
    groups[label]=(groups[label] || 0)+1;
  }
  const roles=Object.entries(groups).map(([label,n])=>n+' '+label);
  if(army.some(u=>id(u)===S.scoutId)) roles.push('1 scouting');
  const orders=roles.length?[roles.join(', ')+'.']:['No combat units.'];
  if(mainMembers.length) {
    const at=main.objective;
    if(main.state==='gather') orders.push('Gathering at '+Math.round(rally.x)+', '+Math.round(rally.y)+'. '+
      gathered+'/'+reachableMain.length+' reachable main units at rally. Launch requires '+Math.ceil(C.gatherFraction*reachableMain.length)+' gathered.');
    else orders.push('Main squad: '+main.state+' toward '+Math.round(at.x)+', '+Math.round(at.y)+'.');
  }
  return {why:[wave.objective+' — '+why], mines:sevenMineReport(assigned,needMiningBase),
    army:orders, spending:sevenSpendingReport(C.commander.priority[objective])};
}

function sevenRaiderReports() {
  const mine=safeBases[0]?.mine;
  const miners=workers.filter(u=>u.getCurrentOrderName()==='Mine').length;
  const raiders=own.filter(u=>u.getTypeName()==='Raider');
  const orders={};
  for(const u of raiders) {
    const action=u.getCurrentOrderName() || 'idle';
    orders[action]=(orders[action] || 0)+1;
  }
  const unit=S.raiderTransition?'Archer':'Raider';
  const archerCount=own.filter(u=>u.getTypeName()==='Archer').length;
  return {why:['Raiders — one-base opening. '+(S.raiderTransition?'Producing Archers after seeing '+S.raiderTransition.type+'. ':'')+workers.length+'/12 Workers, '+done('Barracks').length+'/2 finished Barracks.'],
    mines:sevenMineReport(mine?{[id(mine)]:miners}:{},false),
    army:[raiders.length+' Raiders. '+(S.raiderTransition?archerCount+' Archers. ':'')+Object.entries(orders).map(([action,n])=>n+' '+action).join(', ')],
    spending:sevenSpendingReport(workers.length<10?['Worker','Barracks',unit]:['Barracks',unit,'Worker'])};
}

// Per-game geometry. Only plain values survive between AI calls, never Scope wrappers.
function predictStarts(friends, known, count, mines, width, height, distance) {
  if(!count || friends.length!==known.length+count || mines.length<4) return [];
  const transforms=[
    p=>({x:width-p.x,y:height-p.y}),
    p=>({x:width-p.x,y:p.y}),
    p=>({x:p.x,y:height-p.y})
  ];
  if(width===height) transforms.push(p=>({x:p.y,y:p.x}),p=>({x:width-p.y,y:height-p.x}));
  // Bucket mines so a two-tile tolerance for hand-built maps stays cheap.
  const buckets=new Map();
  const key=(x,y)=>x+','+y;
  for(const m of mines) {
    const k=key(Math.floor(m.x/3),Math.floor(m.y/3));
    if(!buckets.has(k)) buckets.set(k,[]);
    buckets.get(k).push(m);
  }
  function matches(p) {
    const x=Math.floor(p.x/3),y=Math.floor(p.y/3);
    for(let i=x-1;i<=x+1;i++) for(let j=y-1;j<=y+1;j++)
      if(buckets.get(key(i,j))?.some(m=>distance(m,p)<=2)) return true;
    return false;
  }
  const candidates=[];
  for(const transform of transforms) {
    const points=friends.map(transform);
    if(points.some(p=>friends.some(f=>distance(p,f)<12) || !mines.some(m=>distance(m,p)<14))) continue;
    if(known.some(k=>!points.some(p=>distance(p,k)<5))) continue;
    const missing=points.filter(p=>!known.some(k=>distance(p,k)<5));
    if(missing.length!==count) continue;
    candidates.push({missing,score:mines.filter(m=>matches(transform(m))).length});
  }
  candidates.sort((a,b)=>b.score-a.score);
  const best=candidates[0];
  if(!best || best.score<mines.length*.8 || best.score-(candidates[1]?.score||0)<mines.length*.1) return [];
  return best.missing;
}

function createMapIntel(scope,home,mines,distance) {
  const width=scope.getMapWidth(),height=scope.getMapHeight(),team=scope.getMyTeamNumber();
  const allies=[],opponents=[],starts={};
  for(const n of scope.getArrayOfPlayerNumbers()) {
    const t=scope.getTeamNumber(n);
    if(!t) continue;
    (t===team?allies:opponents).push(n);
    starts[n]=scope.getStartLocationForPlayerNumber(n);
  }
  if(allies.some(n=>!starts[n])) {
    const castles=scope.getBuildings({type:'Castle',team});
    for(const n of allies) {
      const own=castles.filter(c=>c.getOwnerNumber()===n);
      if(!starts[n] && own.length===1) starts[n]={x:own[0].getX(),y:own[0].getY()};
    }
  }
  const friendly=allies.map(n=>starts[n]).filter(Boolean);
  const known=opponents.map(n=>starts[n]).filter(Boolean);
  const missing=opponents.length-known.length;
  const sites=mines.map((m,index)=>({x:m.getX(),y:m.getY(),id:m.getUnitID(),index}));
  const guesses=friendly.length===allies.length ? predictStarts(friendly,known,missing,sites,width,height,distance) : [];
  const byMine=Object.fromEntries(sites.map(m=>[m.id,m]));
  const intel={byMine,width,height,allies,opponents,starts,known,missing,guesses,observed:[],sites,
    cols:Math.ceil(width/10),rows:Math.ceil(height/10),ranks:new Map()};
  if(!friendly.length) friendly.push(home);
  for(const m of sites) m.friendlyDistance=Math.min(...friendly.map(p=>distance(p,m)));
  intel.explore=sites.filter(m=>m.friendlyDistance>=14).sort((a,b)=>b.friendlyDistance-a.friendlyDistance||a.id-b.id);
  for(const p of friendly.concat(known,guesses)) mineRanking(intel,p,distance);
  refreshMapTargets(intel,home,distance);
  return intel;
}

function mineRanking(intel,p,distance) {
  const key=p.x+','+p.y;
  if(!intel.ranks.has(key)) {
    const distances={};
    for(const m of intel.sites) distances[m.id]=distance(m,p);
    const sorted=intel.sites.slice().sort((a,b)=>distances[a.id]-distances[b.id]||a.id-b.id);
    intel.ranks.set(key,{distances,sorted,near:sorted.filter(m=>distances[m.id]<14)});
  }
  return intel.ranks.get(key);
}

function refreshMapTargets(intel,home,distance) {
  const byHome=(a,b)=>distance(a,home)-distance(b,home)||a.x-b.x||a.y-b.y;
  const targets=intel.known.concat(intel.observed.slice().sort(byHome),intel.guesses.slice().sort(byHome));
  intel.targets=targets;
  const ranks=targets.map(p=>mineRanking(intel,p,distance));
  for(const m of intel.sites) m.enemyDistance=Math.min(...ranks.map(r=>r.distances[m.id]));
  const origin=ranks[0]?.distances;
  intel.search=targets.concat(origin ? intel.sites.slice().sort((a,b)=>origin[a.id]-origin[b.id]||a.x-b.x||a.y-b.y) : intel.explore);
}

// Only markerless opponents need vision checks. A sighting is an objective,
// never proof that an expansion was the owner's original starting Castle.
function updateMapSight(intel,scope,buildings,home,distance) {
  if(!intel.missing) return;
  let changed=false;
  for(const b of buildings) {
    if(b.getTypeName()!=='Castle' || intel.starts[b.getOwnerNumber()]) continue;
    const x=b.getX(),y=b.getY();
    if(!intel.observed.some(p=>p.x===x && p.y===y)) {
      intel.observed.push({x,y});
      changed=true;
    }
  }
  for(const points of [intel.guesses,intel.observed]) {
    for(let i=points.length-1;i>=0;i--) {
      const p=points[i];
      if(!scope.canSeeField(p.x,p.y)) continue;
      if(points===intel.observed && buildings.some(b=>b.getTypeName()==='Castle' && b.getX()===p.x && b.getY()===p.y)) continue;
      points.splice(i,1);
      changed=true;
    }
  }
  if(changed) refreshMapTargets(intel,home,distance);
}

// Use reachable mine edges: the centre of a gold mine is blocked terrain.
function naturalWolfRun(scope, worker, starts, mines, speed) {
  if(!worker || !speed || starts.some(p=>!p)) return null;
  const seed={x:Math.ceil(worker.getX()),y:Math.ceil(worker.getY())};
  const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
  const edge=p=>{
    const q=scope.getClosestReachableField(seed.x,seed.y,p.x,p.y);
    return q && distance(q,p)<6 ? q : null;
  };
  const walk=(a,b)=>scope.getGroundDistanceForType(a.x,a.y,b.x,b.y,'wolf');
  const approaches=mines.map(m=>({mine:{x:m.getX(),y:m.getY()},id:m.getUnitID()}))
    .map(m=>({...m,edge:edge(m.mine)})).filter(m=>m.edge);
  const ends=starts.map((start,i)=>{
    const from=edge(start);
    if(!from) return null;
    return approaches.filter(m=>distance(start,m.mine)>=14 && distance(start,m.mine)<distance(starts[1-i],m.mine))
      .map(m=>({...m,length:walk(from,m.edge)})).filter(m=>m.length>0)
      .sort((a,b)=>a.length-b.length || a.id-b.id)[0]?.edge;
  });
  if(ends.some(p=>!p)) return null;
  const length=walk(ends[0],ends[1]);
  return length>0 ? length/speed : null;
}

function observeTwoDen() {
  if(S.reachedTwoBaseSaturation) return;
  if(workers.length>=2*C.workersPerMine && bases.length>=2) {
    const activeMines=new Set(bases.filter(b=>b.finished && b.mine).map(b=>id(b.mine)));
    if(activeMines.size>=2) {
      const miners=new Map();
      for(const w of workers) {
        if(w.getCurrentOrderName()!=='Mine') continue;
        const mine=w.getValue('goldMine')?.id;
        if(activeMines.has(mine)) miners.set(mine,(miners.get(mine)||0)+1);
      }
      if([...miners.values()].filter(count=>count>=C.workersPerMine).length>=2) {
        S.reachedTwoBaseSaturation=true;
        delete S.is2Den;
        delete S.wolfOpenings;
        return;
      }
    }
  }
  const opponents=S.wolfOpenings || (S.wolfOpenings={});
  // Assume the opponent starts its first Den at 0:40 and trains continuously.
  const denReady=40+scope.getTypeFieldValue('wolvesden','buildTime')/20;
  const trainSeconds=scope.getTypeFieldValue('wolf','buildTime')/20;
  for(const wolf of enemyWrappers) {
    if(wolf.getTypeName()!=='Wolf' || wolf.getOrigin()!=='trained') continue;
    if(!bases.some(b=>dist(b,pos(wolf))<=C.threatRadius)) continue;
    const owner=wolf.getOwnerNumber();
    const record=opponents[owner] || (opponents[owner]={arrived:new Set()});
    record.lastContact=now;
    if(S.is2Den) continue;
    record.arrived.add(id(wolf));
    if(record.travel===undefined) {
      const worker=workers.find(onWalkableField);
      if(worker) record.travel=naturalWolfRun(scope,worker,[mapIntel.starts[owner],start],
        mines,scope.getTypeFieldValue('wolf','movementSpeed')*20);
    }
    if(record.travel==null) continue;
    const oneDenArrival=denReady+record.travel+record.arrived.size*trainSeconds;
    if(now<oneDenArrival) {
      scope.traceVenibot?.('two-den',owner,record.arrived.size,oneDenArrival);
      S.is2Den={owner,time:now,arrived:record.arrived.size,travel:record.travel,oneDenArrival};
    }
  }
}

// A Wolf's target order can be issued from across the map. Keep the
// Castle builder working until the Wolf is within half a tile of biting.
function wolfNearBuilder(wolf,builder) {
  return P.edge(wolf,builder)<=wolf.range+0.5;
}
function foundationContact(worker,post,wolves){
  const a=ownSnapshots[id(worker)];
  return wolves.filter(e=>{
    if(e.type!=='Wolf' || dist(e,post)>6 || P.edge(a,e)>a.range+4)return false;
    const ally=ownSnapshots[e.targetId];
    if(!(ally && (ally.type==='Worker' || ally.type==='Archer') && P.edge(e,ally)<=e.range+2) &&
       !army.some(b=>b.getTypeName()==='Archer' && P.edge(e,ownSnapshots[id(b)])<=e.range+1))return false;
    const walk=scope.getGroundDistance(Math.ceil(a.x),Math.ceil(a.y),Math.ceil(e.x),Math.ceil(e.y));
    return dist(a,e)<2 || (walk>0 && walk<=7);
  }).sort((l,r)=>l.hp-r.hp || dist(a,l)-dist(a,r) || l.id-r.id)[0];
}
function positionCastleBuilder(builder,castle,record,wall){
  const a=pos(builder),pad=castle.getBuildPosition(),size=castle.getFieldValue('size');
  if(!wall || wall.Castle.x!==pad.x || wall.Castle.y!==pad.y)return false;
  const join=wall.Barracks,n=scope.getTypeFieldValue('barracks','size');
  const gap=(q,p,s)=>Math.hypot(Math.max(p.x-1-q.x,0,q.x-(p.x-1+s)),Math.max(p.y-1-q.y,0,q.y-(p.y-1+s)));
  const seats=(wall.builderSeats || [wall.pocket,...wall.cover]).filter(q=>gap(q,pad,size)<=.75 &&
    scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y)) &&
    scope.isReachable(Math.ceil(a.x),Math.ceil(a.y),Math.ceil(q.x),Math.ceil(q.y)));
  if(!seats.length || (!record.sideWorker && seats.some(q=>dist(a,q)<.85)))return false;
  const seat=seats.sort((l,r)=>gap(l,join,n)-gap(r,join,n) || dist(a,l)-dist(a,r))[0];
  if(dist(a,seat)<.7)return false;
  if(record.sideWorker!==id(builder)){
    record.sideWorker=id(builder);
    record.sideSince=now;
  }
  if(now-record.sideSince>12)return false;
  record.lastProgress=now;
  usedWorkers[id(builder)]=true;
  scope.order('Move',[builder],seat);
  return true;
}
function isTwoDenTower(b){
  const natural=byID[S.naturalId];
  return S.is2Den && b.getTypeName()==='Watchtower' &&
    (S.investments[id(b)]?.twoDenTower || (natural && dist(pos(b),pos(natural))<14));
}

function planWorkerDefence(cageTargets){
  const mainLine=bases.find(b=>b.finished && b.mine && dist(b,home)<3);
  const forwardHouses=mainLine && bases.length===1 ? typed('House').filter(b=>dist(pos(b),mainLine)>13) : [];
  if(mainLine && bases.length===1 && (cageTargets.size>=3 || workersAtForwardHouse(forwardHouses))) S.workerRushUntil=now+30;
  const workerRush=mainLine && bases.length===1 && now<S.workerRushUntil;
  scope.traceVenibot?.('worker-rush',!!workerRush,cageTargets.size);
  return {mainLine,forwardHouses,workerRush};
}

function releaseForwardWorkers({mainLine,forwardHouses,workerRush},buildCommand){
  const abandonedHouses=new Set(workerRush ? forwardHouses.map(id) : []);
  // Redirect a builder still walking to the wall. A placed Barracks is already paid for.
  const barracksOrder=S.pending.Barracks;
  if(workerRush && barracksOrder && dist(barracksOrder,home)>13 && !typed('Barracks').length){
    const w=byID[barracksOrder.worker];
    if(w && w.getCurrentOrderName()===buildCommand)order('Mine',[w],{unit:mainLine.mine},1);
    delete S.pending.Barracks;
  }
  if(abandonedHouses.size){
    for(const w of workers){
      if(w.getCurrentOrderName()!=='Repair' || !abandonedHouses.has(w.getValue('targetUnit')?.id))continue;
      order('Mine',[w],{unit:mainLine.mine},1);
      usedWorkers[id(w)]=true;
    }
  }
  return abandonedHouses;
}

// Hold only once an enemy is within this particular defender's melee range.
// Reserve the crew while the attackers remain near the Castle or its workforce.
function defendWorkerCages() {
  const engaged = new Set();
  const previous = S.workerCages || {};
  S.workerCages = {};
  const enemies = visible.filter(e=>e.type==='Worker' && !e.flying && e.damage>0);
  if (enemies.length<3 && !Object.keys(previous).length) return engaged;
  const wrappers = new Map(enemyWrappers.map(w=>[id(w),w]));
  const finished = bases.filter(b=>b.finished);
  if (!finished.length || !enemies.length) return engaged;
  const workforce = new Map(finished.map(b=>[b.id,[]]));
  for (const w of workers) {
    if (id(w)===S.scoutId || ['Attack','AMove','Hold Position'].includes(w.getCurrentOrderName())) continue;
    const a = ownSnapshots[id(w)];
    // Builders and newly trained Workers can be between mining assignments.
    const line = workforce.get(S.jobs[a.id]) ||
      workforce.get(finished.reduce((best,b)=>dist(a,b)<dist(a,best)?b:best).id);
    line.push(a);
  }
  for (const base of finished) {
    const threatened = new Set(enemies.filter(e=>workforce.get(base.id).some(w=>P.edge(e,w)<=5)).map(e=>e.id));
    const local = enemies.filter(e=>!engaged.has(e.id) && (dist(e,base)<13 || threatened.has(e.id)));
    const prior = previous[base.id];
    const centre=workerRushCentre(local,threatened,wrappers);
    const targets = local.filter(e=>prior?.targets.includes(e.id) || (centre && dist(e,centre)<=3));
    if (!targets.length) continue;
    const anchor = centre || targets[0];
    const crew = (prior?.crew || []).filter(wid=>byID[wid] && !usedWorkers[wid]);
    const vacancies = Math.ceil(targets.length*1.35)-crew.length;
    if (vacancies>0) {
      const recruits = workers.filter(w=>!crew.includes(id(w)) && !usedWorkers[id(w)] && id(w)!==S.scoutId &&
        (dist(pos(w),base)<13 || (threatened.has(anchor.id) && dist(pos(w),anchor)<8)) &&
        !Object.values(S.pending).some(p=>p.worker===id(w)) && !Object.values(S.repairs).some(r=>r.worker===id(w)) &&
        !/^Build |^Repair$/.test(w.getCurrentOrderName() || ''))
        .sort((a,b)=>Number(dist(pos(b),base)<13)-Number(dist(pos(a),base)<13) ||
          dist(pos(a),anchor)-dist(pos(b),anchor) || id(a)-id(b))
        .slice(0,vacancies);
      crew.push(...recruits.map(id));
    }
    if (!crew.length) continue;
    S.workerCages[base.id] = {crew, targets:targets.map(e=>e.id)};
    for (const e of targets) engaged.add(e.id);
    for (const wid of crew) {
      const worker = byID[wid], a = ownSnapshots[wid];
      const nearest = targets.reduce((best,e)=>P.edge(a,e)<P.edge(a,best) ? e : best);
      usedWorkers[wid] = true;
      if (P.edge(a,nearest)<=a.range) {
        if (worker.getCurrentOrderName()!=='Hold Position') order('Hold Position',[worker],null,1);
      } else if (worker.getCurrentOrderName()!=='Attack' || a.targetId!==nearest.id) {
        order('Attack',[worker],{unit:wrappers.get(nearest.id)},1);
      }
    }
  }
  return engaged;
}

// Capture the totals immediately before first contact, including casualties on the contact update.
// Compare local defense with partial and full relief from other squads.
function forecastBaseRelief(available) {
  if(army.length<8 || bases.filter(b=>b.finished).length<3) return null;
  const raids=bases.filter(b=>b.finished).map(base=>{
    const probe=S.perimeter;
    const warned=probe?.base===base.id && now-probe.lastContact<12;
    const radius=warned ? 33 : 22;
    const enemies=visible.filter(e=>!e.building && e.damage>0 && e.type!=='Worker' && dist(e,base)<radius &&
      (!warned || !bases.some(other=>other.finished && dist(other,e)+2<dist(base,e))));
    return {base,enemies,power:enemies.reduce((sum,e)=>sum+P.power(e),0)};
  }).filter(r=>r.enemies.length>=4).sort((a,b)=>b.power-a.power || a.base.id-b.base.id);
  const raid=raids[0];
  if(!raid) return null;
  const {base,enemies}=raid;
  if(S.relief?.base===base.id && now-S.relief.time<4) return S.relief;
  const plan={base:base.id,time:now,units:[]};
  const defenders=observations.filter(a=>a.damage>0 && a.type!=='Worker' && dist(a,base)<15);
  const localIds=new Set(defenders.map(a=>a.id));
  // Keep soldiers already in contact at a different fight on their existing task.
  const donors=available.map(u=>ownSnapshots[id(u)]).filter(a=>!localIds.has(a.id) &&
    !visible.some(e=>e.damage>0 && dist(e,base)>=22 && P.edge(a,e)<=Math.max(a.range,e.range)+2));
  if(!donors.length || enemies.some(e=>!e.supported)) return plan;
  const castle=ownSnapshots[base.id];
  const assets=workers.map(w=>ownSnapshots[id(w)]).filter(a=>dist(a,base)<11).slice(0,6)
    .map(a=>({...a,damage:0,workerRole:'mine'}));
  if(castle && !localIds.has(castle.id)) assets.push({...castle,protectedAsset:true});
  const config={...C.predictor,horizonTicks:320,stepTicks:10,protectAssets:true};
  const forecast=extra=>{
    S.stats.predictionCalls++;
    return P.simulate(defenders.concat(assets,extra),enemies,'approach',base,config);
  };
  const alone=forecast([]);
  const score=f=>f.losses[1]-f.losses[0]-50*f.deadWorkers.length-200*Number(f.lostBuilding);
  plan.local=score(alone);
  if(alone.alive[1]===0 || (plan.local>=0 && alone.alive[1]<=enemies.length/2)) return plan;
  const arrivals=[];
  for(const a of donors) {
    const tile=reachableFrom(byID[a.id],base.x,base.y);
    if(!tile || dist(tile,base)>6) continue;
    const walk=scope.getGroundDistance(Math.ceil(a.x),Math.ceil(a.y),tile.x,tile.y);
    if(walk<0) continue;
    const direct=Math.max(1,dist(a,base)),scale=Math.max(1,walk/direct);
    arrivals.push({a:{...a,x:base.x+(a.x-base.x)*scale,y:base.y+(a.y-base.y)*scale},eta:walk/a.speed});
  }
  arrivals.sort((a,b)=>a.eta-b.eta || a.a.id-b.a.id);
  let best=plan.local;
  for(const count of new Set([Math.ceil(arrivals.length/2),arrivals.length])) {
    if(!count) continue;
    const team=arrivals.slice(0,count).map(v=>v.a);
    const value=score(forecast(team));
    if(value>best) {best=value;plan.units=team.map(a=>a.id);}
  }
  plan.reinforced=best;
  // The local forecast assumes these defenders stay. Recall only the ones
  // whose previous squad destination would otherwise take them out of the fight.
  if(plan.units.length) {
    plan.hold=available.filter(u=>{
      const squad=S.squads[S.assignment[id(u)]];
      return localIds.has(id(u)) && squad?.objective && dist(squad.objective,base)>15;
    }).map(id);
  }
  return plan;
}

// Compare a rally withdrawal with advancing from the mine just defended.
function compareForwardPush(members,rally,outer) {
  const goal=enemyStarts[0];
  if(!goal || dist(rally,outer)<15) return null;
  const near=members.filter(u=>dist(pos(u),outer)<20);
  if(near.length<12 || near.length<members.length*0.65) return null;
  if(!memory.some(e=>!e.building && e.damage>0 && e.type!=='Worker' && now-e.seen<35 && dist(e,outer)<23)) return null;
  const origin=near.filter(onWalkableField).sort((a,b)=>dist(pos(a),outer)-dist(pos(b),outer))[0];
  if(!origin) return null;
  // Public mines on the same flank provide waypoints under fog.
  const sites=mines.map(pos).filter(m=>dist(m,goal)<dist(outer,goal)-12 &&
    dist(m,outer)>15 && dist(outer,m)+dist(m,goal)<dist(outer,goal)*1.2);
  sites.sort((a,b)=>dist(outer,a)-dist(outer,b));
  const route=[];
  let previous=outer;
  for(const site of sites.concat(goal)) {
    if(dist(site,goal)>=dist(previous,goal)) continue;
    const tile=reachableFrom(origin,site.x,site.y);
    if(!tile || dist(tile,site)>7) continue;
    route.push(tile); previous=tile;
  }
  if(!route.length) return null;
  const point=route[0], walk=scope.getGroundDistance(Math.ceil(origin.getX()),Math.ceil(origin.getY()),point.x,point.y);
  if(walk<=0 || walk>dist(pos(origin),point)*1.65+5) return null;
  const contacts=memory.filter(e=>e.damage>0 && !e.lastPositionCleared &&
    (e.building || now-e.seen<20) && (dist(e,outer)<23 || dist(e,point)<20));
  const team=near.map(u=>ownSnapshots[id(u)]);
  const config={...C.predictor,horizonTicks:240,stepTicks:10};
  const trade=f=>f.losses[1]-f.losses[0];
  const rallyScore=trade(P.simulate(team,contacts,'retreat',rally,config));
  const pushTrade=trade(P.simulate(team,contacts,'approach',outer,config));
  const exposed=bases.filter(b=>b.finished && b.id!==outer.id).reduce((sum,b)=>{
    const guard=army.filter(u=>!near.includes(u) && dist(pos(u),b)<16).reduce((n,u)=>n+P.power(ownSnapshots[id(u)]),0);
    return sum+Math.max(0,b.defenseDemand-b.support-guard);
  },0);
  // Value first contact at the mine at one worker, discounted for detours and uncovered bases.
  const pushScore=pushTrade+cost('Worker')-Math.max(0,walk-dist(pos(origin),point))-exposed;
  return {time:now,choice:pushScore>rallyScore?'push':'rally',base:outer.id,route,
    troops:near.length,contacts:contacts.length,rallyScore,pushScore,exposed};
}

function reassessForwardPush(travelers, push, rally) {
  const team=travelers.map(u=>ownSnapshots[id(u)]);
  let core=[];
  for(const anchor of team) {
    const nearby=team.filter(u=>dist(u,anchor)<=15);
    if(nearby.length>core.length) core=nearby;
  }
  const point=push.route[push.index];
  const contacts=visible.filter(e=>e.damage>0 &&
    (dist(e,point)<15 || core.some(u=>dist(u,e)<15)));
  const danger=bases.some(b=>b.finished && b.defenseDemand>b.support+totalPower*0.35);
  const report={time:now,core:core.length,assigned:team.length,contacts:contacts.length,point};
  if(danger || core.length<8 || core.length<team.length/2 || S.squads.main?.state==='retreat')
    return {...report,continue:false,reason:danger?'base under pressure':'squad scattered or retreating'};
  const config={...C.predictor,horizonTicks:240,stepTicks:10};
  const advance=P.simulate(core,contacts,'approach',point,config);
  const withdraw=P.simulate(core,contacts,'retreat',rally,config);
  const trade=f=>f.losses[1]-f.losses[0];
  return {...report,continue:advance.survival>=C.retreatSurvival && trade(advance)>=trade(withdraw),
    advance:trade(advance),withdraw:trade(withdraw),survival:advance.survival};
}

// Keep one mine, builder and army destination through survey, payment and construction.
function planOpeningExpansion() {
  let mission=S.expansionMission;
  // Pressure a Workshop opening with the first Catapult before sending the third builder.
  if(S.mechLine && !mission && bases.length===2 && now<440 &&
     (S.firstAttackAt===undefined || now-S.firstAttackAt<75))return null;
  const soloThird=bases.length===2 && ((S.groupedScout?.forward && S.groupedScout.handoff) ||
    (typeof canSurveyThird==='function' && canSurveyThird()));
  if(soloThird && mission?.number===3){
    mission.independentBuilder=true;
    delete mission.archerSurvey;
  }
  const archers=army.filter(u=>u.getTypeName()==='Archer');
  const earlyThird=!S.archerOpening && !S.raiderOpening && bases.length===2 && S.phase>=2 &&
    workers.length>=C.expansionMinWorkers[2] && archers.length>=C.archersPerCatapult &&
    !army.some(u=>u.getTypeName()==='Catapult');
  function dangerousRoute(site){
    const from=bases.slice().sort((a,b)=>dist(a,site)-dist(b,site))[0];
    const dx=site.x-from.x,dy=site.y-from.y;
    return memory.some(e=>{
      if(!e.damage || e.lastPositionCleared || (!e.building && now-e.seen>12))return false;
      const along=Math.max(0,Math.min(1,((e.x-from.x)*dx+(e.y-from.y)*dy)/(dx*dx+dy*dy||1)));
      return dist(e,{x:from.x+along*dx,y:from.y+along*dy})<Math.max(10,e.range+4);
    });
  }
  if(mission) {
    const site=bases.find(b=>b.mine && id(b.mine)===mission.mine);
    if(site?.finished || bases.filter(b=>b.finished).length<mission.number-1) return null;
    if(site || S.pending.Castle) return mission;
    if(mission.archerSurvey){
      if(army.some(u=>u.getTypeName()==='Catapult'))delete mission.archerSurvey;
      else if(!earlyThird || dangerousRoute(mission) || now-mission.started>45){
        if(byID[mission.builder])move(byID[mission.builder],home);
        S.nextArcherSurvey=now+25;
        return null;
      }
    }
    const mine=mines.find(m=>id(m)===mission.mine);
    if(!mine || excludedMines.has(mission.mine) || !mineAvailable(mine) ||
       memory.some(e=>buildingDeniesMine(e,mission))) mission=null;
  }
  if(!mission) {
    if(S.raiderOpening || S.pending.Castle || !bases.every(b=>b.finished)) return null;
    const survey=!soloThird && earlyThird && !(now<S.nextArcherSurvey);
    if(!soloThird && !survey && !opening.prepareExpansion()) return null;
    const sites=expansionMines.filter(m=>mineAvailable(m) && (!postOpening || !lowMine(m)) && !bases.some(b=>dist(b,pos(m))<14) &&
      !memory.some(e=>buildingDeniesMine(e,pos(m))) && homeSideMine(m)).map(m=>({...pos(m),mine:id(m)}));
    const independentBuilder=soloThird || (bases.length===1 && !S.proxyOpening && !S.archerOpening);
    const surveyor=independentBuilder ? builderNear(home,true) : army[0];
    if(!surveyor) return null;
    const costs=mineRouteCosts(surveyor,sites);
    const walk=p=>costs[p.x+','+p.y]??Infinity;
    const site=sites.filter(p=>Number.isFinite(walk(p)) && (!survey || (!dangerousRoute(p) && surveySafe(mines.find(m=>id(m)===p.mine))))).sort((a,b)=>walk(a)-walk(b)||a.mine-b.mine)[0];
    if(!site) return null;
    mission={...site,number:bases.length+1,independentBuilder};
    if(survey){mission.archerSurvey=true;mission.started=now;}
  }
  let w=byID[mission.builder];
  if(!w || usedWorkers[id(w)] || /^Build |^Repair$/.test(w.getCurrentOrderName()||'')) {
    w=builderNear(mission,true);
    mission.builder=w && id(w);
  }
  if(mission.archerSurvey && w){
    const a=pos(w);
    const group=archers.filter(b=>archers.filter(other=>dist(pos(b),pos(other))<8).length>=3);
    const lead=group.sort((l,r)=>dist(pos(l),mission)-dist(pos(r),mission))[0];
    const atSite=scope.canSeeField(mission.x,mission.y) && group.filter(b=>dist(pos(b),mission)<12).length>=3;
    const goal=atSite ? mission : lead && pos(lead);
    mission.covered=false;delete mission.waypoint;
    if(!goal)return mission;
    const steps=Math.max(1,Math.ceil(dist(a,goal)/3));
    const edge=reachableFrom(w,goal.x,goal.y);
    const walk=edge && scope.getGroundDistance(a.x,a.y,edge.x,edge.y);
    let clear=edge && dist(edge,goal)<5 && walk>=0 && walk<=dist(a,goal)*1.35+4;
    for(let i=0;clear && i<=steps;i++){
      clear=scope.canSeeField(a.x+(goal.x-a.x)*i/steps,a.y+(goal.y-a.y)*i/steps);
    }
    if(clear){mission.waypoint={x:goal.x,y:goal.y};mission.covered=atSite;}
    else if(w.getCurrentOrderName()==='Move')order('Stop',[w],null,1);
  }
  return mission;
}

// Compare whole allocations. Each forecast starts defenders at their real positions.
// An Archer sent across the map is absent from the donor's simulated fight.
function allocateDefenders(groups, previous) {
  if (groups.length < 2) return null;
  const contacts = groups.map(g => {
    const attackers = g.threats.slice(0,16);
    const assets = g.workers.slice(0,16).map(w=>({...w,damage:0}))
      .concat(g.structures.slice(0,4).map(b=>({...b,protectedAsset:true})));
    return {g,attackers,assets,pressure:attackers.reduce((sum,e)=>sum+P.power(e),0),
      routes:new Map(),costs:new Map()};
  });
  const units = new Map();
  for (const site of contacts) {
    const nearby = own.map(u=>ownSnapshots[id(u)]).filter(a=>a.type!=='Worker' && a.damage>0 &&
      dist(a,site.g.point)<36).sort((a,b)=>dist(a,site.g.point)-dist(b,site.g.point)||a.id-b.id);
    for (const a of nearby) {
      const targets = site.attackers.filter(e=>e.flying?a.air:a.ground)
        .sort((l,r)=>P.edge(a,l)-P.edge(a,r)||l.id-r.id);
      let eta=Infinity;
      for(const e of targets) {
        const gap=P.edge(a,e);
        if(gap<=a.range && gap>=a.minRange){eta=0;break;}
        const to=reachableFrom(byID[a.id],e.x,e.y);
        if(!to || dist(to,e)>a.range+a.radius+e.radius+1) continue;
        eta=Math.max(0,gap-a.range,a.minRange-gap)/Math.max(0.1,a.speed);
        break;
      }
      if(!Number.isFinite(eta)) continue;
      units.set(a.id,a);
      const continuing=Object.values(previous).some(plan=>plan.progress.some(p=>
        p.id===a.id && site.attackers.some(e=>e.id===p.target)));
      site.routes.set(a.id,{eta,continuing});
      if(site.routes.size===16) break;
    }
  }
  if(!contacts.some((s,i)=>contacts.slice(i+1).some(other=>
    Array.from(s.routes.keys()).some(k=>other.routes.has(k))))) return null;

  const guards=Array.from(units.values()).sort((a,b)=>a.id-b.id);
  function propose(balance,keep) {
    const plan=contacts.map(()=>[]);
    const strength=contacts.map(()=>0);
    for(const a of guards){
      let best=-1,lowest=Infinity;
      contacts.forEach((site,i)=>{
        const route=site.routes.get(a.id);
        if(!route) return;
        const cost=route.eta-(route.continuing?keep:0)+balance*strength[i]/Math.max(1,site.pressure);
        if(cost<lowest){lowest=cost;best=i;}
      });
      plan[best].push(a);
      strength[best]+=P.power(a);
    }
    return plan;
  }
  function cost(site,team) {
    const key=team.map(a=>a.id).join(',');
    if(site.costs.has(key)) return site.costs.get(key);
    const config={...C.predictor,horizonTicks:320,stepTicks:5,protectAssets:true};
    const fight=P.simulate(team.concat(site.assets),site.attackers,'approach',site.g.point,config);
    S.stats.predictionCalls++;
    let firstCover=16,travel=0;
    for(const a of team){
      const r=site.routes.get(a.id);
      firstCover=Math.min(firstCover,r.eta);
      travel+=r.eta*(r.continuing?0.5:1);
    }
    if(site.assets.some(b=>b.building && b.damage>0 && site.attackers.some(e=>
      (e.flying?b.air:b.ground) && P.edge(b,e)<=b.range))) firstCover=0;
    const value=100*fight.deadWorkers.length+160*Number(fight.lostBuilding)+fight.losses[0]-
      0.35*fight.losses[1]+firstCover*Math.min(10,site.assets.length)+travel;
    site.costs.set(key,value);
    return value;
  }
  let best,minimum=Infinity;
  for(const [balance,keep] of [[0,4],[5,3],[12,2],[5,0]]){
    const plan=propose(balance,keep);
    const score=plan.reduce((sum,team,i)=>sum+cost(contacts[i],team),0);
    if(score<minimum){minimum=score;best=plan;}
  }
  return new Map(groups.map((group,i)=>[group,new Set(best[i].map(a=>a.id))]));
}

// Keep the same bows on a Raider that has entered the main, even between hits.
function pursueMainRaider() {
  const guards = new Set();
  const main = bases.find(b => b.id === S.startingCastleId);
  let chase = S.mainRaider;
  let target = chase && visible.find(e => e.id === chase.target);
  const newIntruder = !target && main && visible.some(e=>e.type==='Raider' && dist(e,main)<=16);
  if (!main || (target ? dist(target,main) > 30 : chase && (now-chase.seen > 30 || newIntruder))) {
    delete S.mainRaider;
    chase = target = null;
  }
  if (!main) return guards;
  if (!chase) {
    target = visible.filter(e => e.type === 'Raider' && dist(e,main) <= 16)
      .sort((a,b) => dist(a,main)-dist(b,main) || a.id-b.id)[0];
    if (!target) return guards;
    chase = S.mainRaider = {target:target.id, x:target.x, y:target.y, guards:[]};
  }
  if (target) {
    delete chase.sweep;
    const step = dist(chase,target);
    if (step > .5) {
      const lookAhead = Math.min(6,step*3);
      const point = {x:target.x+(target.x-chase.x)*lookAhead/step,y:target.y+(target.y-chase.y)*lookAhead/step};
      chase.search = dist(point,main) <= 30 ? point : null;
    }
    Object.assign(chase,{x:target.x,y:target.y,seen:now});
  }
  const bows = army.filter(u => u.getTypeName() === 'Archer' && dist(pos(u),main) <= 36)
    .sort((a,b) => Number(chase.guards.includes(id(b)))-Number(chase.guards.includes(id(a))) ||
      dist(pos(a),chase)-dist(pos(b),chase) || byId(a,b));
  const projection = chase.search || chase;
  let search = projection;
  if (!target && bows.length) {
    // A clear projected tile only rules out that tile. Check reachable pockets
    // around the escape route, remembering which tiles the guards have cleared.
    const sweep = chase.sweep ||= {cleared:{}, orders:{}};
    const lead=pos(bows[0]), candidates=[];
    search = null;
    const cx = Math.round(projection.x), cy = Math.round(projection.y);
    const {width,height}=mapIntel;
    for (let dx=-12; dx<=12; dx++) for (let dy=-12; dy<=12; dy++) {
      const x=cx+dx, y=cy+dy, key=x+','+y;
      if (x<1 || y<1 || x>=width-1 || y>=height-1 ||
          dx*dx+dy*dy>144 || sweep.cleared[key]) continue;
      if (scope.canSeeField(x,y)) { sweep.cleared[key]=true; continue; }
      const point={x,y};
      if (dist(point,main)<=30 && scope.positionIsPathable(x,y)) {
        candidates.push({point,key,score:dist(point,projection)+.25*dist(point,lead)});
      }
    }
    candidates.sort((a,b)=>a.score-b.score || a.point.x-b.point.x || a.point.y-b.point.y);
    let routesTested=0;
    for (const {point,key} of candidates) {
      if (!scope.isReachable(Math.ceil(lead.x),Math.ceil(lead.y),point.x,point.y)) continue;
      // Resume with the remaining points next update if several lie across a cliff.
      if (routesTested++ === 8) { search=projection; break; }
      const route=scope.getGroundDistance(lead.x,lead.y,point.x,point.y);
      if (route>0 && route<=dist(lead,point)+10) { search=point; break; }
      sweep.cleared[key]=true;
    }
    if (!search) { delete S.mainRaider; return guards; }
  }
  chase.guards = bows.slice(0,3).map(id);
  const foe = target && enemyWrappers.find(u => id(u) === target.id);
  for (const uid of chase.guards) {
    const u = byID[uid];
    guards.add(uid);
    if (foe) {
      if (u.getCurrentOrderName() !== 'Attack' || u.getValue('targetUnit')?.id !== chase.target)
        combatOrder('Attack',[u],{unit:foe});
    } else {
      const key=search.x+','+search.y;
      if (chase.sweep.orders[uid]!==key || u.getCurrentOrderName()!=='AMove') {
        combatOrder('AMove',[u],search);
        chase.sweep.orders[uid]=key;
      }
    }
  }
  return guards;
}

// Reserve the response before either opening assigns scouts, escorts or raiders.
function defendAssets(reserved,{contacts=visible,wallActive=lightWolfWall,canHelp=canScreenWolf}={}) {
  const previous = S.assetDefence || {};
  S.assetDefence = {};
  S.evacuatingWorkers = {};
  S.guardTargets = {};
  const assigned = new Set(mainRaiderGuards), managedWorkers = new Set(), handled = new Set(reserved?.handled);
  for (const uid of assigned) S.guardTargets[uid] = S.mainRaider.target;
  if(reserved)for(const uid of reserved.claimed)assigned.add(uid);
  const result = {assigned, managedWorkers, handled, archers:[], assisting:new Set(), coveredContacts:new Set(), confirmedContacts:new Set(), miningLines:[]};
  if(wallActive) {
    for(const wolf of wallWolves) {
      handled.add(wolf.id);
      result.confirmedContacts.add(wolf.id);
    }
    return result;
  }
  const workSites = S.pullWorkSites || (S.pullWorkSites = {});
  for (const key of Object.keys(workSites)) {
    const w = byID[key];
    if (!w || (w.getCurrentOrderName() === 'Mine' && (dist(pos(w),workSites[key]) < 3 ||
      mines.some(m => id(m) === S.jobMines[key] && dist(pos(w),pos(m)) < 3)))) delete workSites[key];
  }
  const enemyById = new Map(enemyWrappers.concat(enemyBuildings).map(u=>[id(u),u]));
  // A guard can meet the raid just ahead of the miners it protects.
  const localGuards=new Map(own.map(u=>ownSnapshots[id(u)])
    .filter(a=>a.type!=='Worker' && a.damage>0 && bases.some(b=>b.finished && dist(a,b)<16)).map(a=>[a.id,a]));
  const focusedGuard=e=>localGuards.get(enemyById.get(e.id).getValue('targetUnit')?.id);
  S.guardForecasts={};
  function planMeleeGuard(guard,contact){
    const miners=workers.filter(w=>!usedWorkers[id(w)] && !/^Build |^Repair$/.test(w.getCurrentOrderName()||''))
      .map(w=>ownSnapshots[id(w)]).filter(a=>dist(a,guard)<16)
      .sort((a,b)=>dist(a,guard)-dist(b,guard)||a.id-b.id);
    const cover=miners.find(a=>!workSites[a.id]);
    if(!cover || contact.length>16 || dist(guard,cover)<=1) return null;
    const point=reachableFrom(byID[guard.id],cover.x,cover.y);
    if(!point || dist(point,cover)>2) return null;
    const support=observations.filter(a=>a.id!==guard.id && a.type!=='Worker' && a.damage>0 && dist(a,guard)<16);
    if(support.length+miners.length>24) return null;
    const helpers=miners.map(a=>({...a,defendWorkSite:a}));
    const enemies=contact.map(e=>({...e,guardTarget:focusedGuard(e)?.id}));
    const config={...C.predictor,horizonTicks:320,stepTicks:5,protectAssets:true,workerPlans:true};
    const forecast=unit=>P.simulate([unit,...helpers,...support],enemies,'approach',point,config);
    const cost=f=>f.losses[0]-f.losses[1]+f.guardLoss+50*f.deadWorkers.length-f.enemyDeathsValue;
    const fight=forecast(guard);
    S.stats.predictionCalls++;
    const decision=S.guardForecasts[guard.id]={fight:cost(fight),regroup:null,choice:'engage'};
    if(decision.fight<=0 && !fight.guardLoss) return decision;
    decision.regroup=cost(forecast({...guard,regroupPoint:point}));
    S.stats.predictionCalls++;
    if(decision.regroup<decision.fight) decision.choice='regroup';
    if(decision.choice!=='engage') decision.point=point;
    return decision;
  }
  for(const guard of localGuards.values()){
    if(guard.range>=1) continue;
    const targetId=byID[guard.id].getValue('targetUnit')?.id;
    const contact=contacts.filter(e=>e.damage>0 && e.ground && P.edge(guard,e)<Math.max(5,e.range+2));
    if(!contact.some(e=>e.id===targetId || focusedGuard(e)?.id===guard.id)) continue;
    const decision=planMeleeGuard(guard,contact);
    if(decision?.point){
      move(byID[guard.id],decision.point);
      assigned.add(guard.id);S.guardTargets[guard.id]=targetId || contact[0].id;
    }
  }
  const hostiles = contacts.filter(e => !handled.has(e.id) && e.damage > 0 && e.ground && (e.type !== 'Worker' ||
    focusedGuard(e) || ['Attack','AMove'].includes(enemyById.get(e.id).getCurrentOrderName())));
  if (!hostiles.length) return result;
  const structures = buildings.map(u=>ownSnapshots[id(u)] || P.snapshot(u,now));
  const assets = workers.map(w=>ownSnapshots[id(w)]).concat(structures);
  const injuries = new Map();
  for (const a of assets) {
    const hit=byID[a.id].getLastAttack();
    if(hit && now-hit.time<3) injuries.set(a.id,hit);
  }
  const groups=[];
  for (const e of hostiles) {
    let victim, best=Infinity;
    const currentTarget=enemyById.get(e.id).getValue('targetUnit')?.id;
    for (const a of assets) {
      // A pursuing Worker cannot move the site it was pulled to defend.
      if (workSites[a.id] && dist(workSites[a.id],e) > 12) continue;
      const gap=P.edge(e,a)-e.range;
      if (gap>(e.flying?12:6)) continue;
      const injury=injuries.get(a.id);
      const score=gap-(injury && dist(injury,e)<4 ? 7:0)-(a.id===currentTarget?4:0);
      if(score<best || (score===best && a.id<victim.id)){best=score;victim=a;}
    }
    const guard=focusedGuard(e);
    if(guard && P.edge(e,guard)<=e.range+2) {victim=guard;best=Math.min(best,0);}
    if(!victim && e.type==='Wolf') {
      victim=Array.from(localGuards.values()).filter(a=>a.type==='Archer' && P.edge(e,a)<a.range+2)
        .sort((a,b)=>dist(e,a)-dist(e,b)||a.id-b.id)[0];
    }
    if(!victim) continue;
    let g=groups.find(other=>dist(other.point,victim)<11);
    if(!g){g={point:victim, threats:[], workers:[], structures:[], urgency:best};groups.push(g);}
    g.threats.push(e);g.urgency=Math.min(g.urgency,best);
    handled.add(e.id);
    const base=nearestThreatBase[e.id];
    if(base) base.defenseDemand-=observedPower(e);
  }
  if(!groups.length) return result;
  // Assign each asset once, including mines between two simultaneous fights.
  for(const a of assets) {
    const g=groups.filter(site=>site.threats.some(e=>P.edge(e,a)<=e.range+(e.flying?13:9)))
      .sort((x,y)=>dist(x.point,a)-dist(y.point,a)||x.point.id-y.point.id)[0];
    if(g) (a.building?g.structures:g.workers).push(a);
  }
  groups.sort((a,b)=>a.urgency-b.urgency || b.workers.length-a.workers.length || a.point.id-b.point.id);
  const allocation=allocateDefenders(groups,previous);
  const distances=new Map();
  function walkFrom(unit,tile) {
    const x=Math.ceil(unit.x), y=Math.ceil(unit.y);
    const key=x+','+y+','+tile.x+','+tile.y;
    if(!distances.has(key)) distances.set(key,scope.getGroundDistance(x,y,tile.x,tile.y));
    return distances.get(key);
  }
  // getGroundDistance uses the Soldier footprint and can substitute a nearby
  // endpoint. Only use a straight-line lower bound when the endpoint is exact.
  const offsets=scope.getTypeFieldValue?.('soldier','circleOffsets');
  const groundFootprint=Array.isArray(offsets) && offsets.length &&
    scope.getTypeFieldValue('soldier','size')<=1 && !scope.getTypeFieldValue('soldier','isFlying') &&
    !scope.getTypeFieldValue('soldier','noCollision');
  const clearEndpoints=new Map();
  function walkLowerBound(unit,tile) {
    const x=Math.ceil(unit.x), y=Math.ceil(unit.y);
    if(!groundFootprint || !scope.positionIsPathable || !scope.isReachable(x,y,tile.x,tile.y)) return 0;
    const key=tile.x+','+tile.y;
    if(!clearEndpoints.has(key)) clearEndpoints.set(key,offsets.every(([dx,dy])=>
      scope.positionIsPathable(Math.ceil(tile.x+dx),Math.ceil(tile.y+dy))));
    // Allow for roundoff in the sum of the exact path's segment lengths.
    return clearEndpoints.get(key) ? Math.max(0,Math.hypot(tile.x-x,tile.y-y)-1e-7) : 0;
  }
  for(const g of groups) {
    const nearestEnemy=a=>Math.min(...g.threats.map(e=>P.edge(e,a)-e.range));
    const priority=(a,b)=>nearestEnemy(a)-nearestEnemy(b)||a.hp-b.hp||a.id-b.id;
    g.workers.sort(priority);g.structures.sort(priority);
    const contact=g.threats.slice().sort((a,b)=>dist(a,g.point)-dist(b,g.point)||a.id-b.id);
    const previousPlan=previous[contact.reduce((v,e)=>Math.min(v,e.id),Infinity)];
    const stalled=new Set((previousPlan?.progress || []).filter(p=>now-p.since>=4).map(p=>p.id));
    const candidates=own.map(u=>ownSnapshots[id(u)]).filter(a=>a.type!=='Worker' && a.damage>0 && !assigned.has(a.id) &&
      (!allocation || allocation.get(g).has(a.id)) &&
      dist(a,g.point)<36 && contact.some(e=>e.flying?a.air:a.ground))
      .sort((a,b)=>Number(stalled.has(a.id))-Number(stalled.has(b.id)) || nearestEnemy(a)/a.speed-nearestEnemy(b)/b.speed || a.id-b.id)
      .filter(a=>contact.some(e=>{
        if(P.edge(a,e)<=a.range) return true;
        const to=reachableFrom(byID[a.id],e.x,e.y);
        return to && dist(to,e)<=a.range+a.radius+e.radius+1;
      })).slice(0,16);
    // Fixed bounds keep multiplayer work deterministic. An unsampled Worker
    // prevents a partial loss forecast from authorising a site-wide withdrawal.
    const miners=g.workers.slice(0,16);
    const staticAssets=g.structures.slice(0,4).map(a=>({...a,protectedAsset:true}));
    const opponents=contact.slice(0,16).map(e=>({...e,guardTarget:focusedGuard(e)?.id}));
    const ground=contact.filter(e=>!e.flying);
    const config={...C.predictor,horizonTicks:320,stepTicks:5,protectAssets:true,workerPlans:!!ground.length};
    const castle=bases.filter(b=>b.id!==S.startingCastleId && contact.some(e=>e.type==='Wolf' && dist(e,b)<20))
      .sort((a,b)=>dist(a,g.point)-dist(b,g.point))[0];
    const castleScreen=!!castle && candidates.some(a=>a.type==='Archer');
    const pursued=new Set();
    if(castleScreen) {
      config.castleScreen=true;
      if(!staticAssets.some(a=>a.id===castle.id)) staticAssets.push({...structures.find(a=>a.id===castle.id),protectedAsset:true});
      for(const e of opponents) {
        const target=enemyById.get(e.id).getValue('targetUnit')?.id;
        if(target===castle.id || candidates.some(a=>a.id===target)) e.guardTarget=target;
        if(e.damage>0 && target) pursued.add(target);
      }
    }
    const buildingUnderAttack=staticAssets.some(a=>injuries.has(a.id) ||
      contact.some(e=>enemyById.get(e.id).getValue('targetUnit')?.id===a.id));
    let calls=0;
    const fallbackPoints=new Map(), meetingPoints=new Map();
    let meeting=null, helpers=[];
    const regroupResults=new Map(), regroupBuildingLosses=new Map();
    const forecast=(count,fighters=[],escapes=new Map(),posture='engage',competitive)=>{
      const comparable=!escapes.size && (posture==='kite' || posture==='regroup');
      const key=comparable ? count+':'+fighters.join(',') : null;
      if (posture==='regroup' && regroupResults.has(key)) return regroupResults.get(key);
      const crew=miners.concat(helpers.filter(a=>!miners.includes(a))).map(a=>({...a,workerRole:fighters.includes(a.id)||castleScreeners.has(a.id)?'fight':escapes.has(a.id)?'escape':'mine',
        regroupPoint:posture==='meet' && fighters.includes(a.id)?meeting:null,
        escapePoint:escapes.get(a.id)?.point,workSite:workSites[a.id] || a}));
      const guards=candidates.slice(0,count).map(a=>stalled.has(a.id)?{...a,ready:Math.max(a.ready,80)}:a);
      const points=posture==='meet'?meetingPoints:fallbackPoints;
      const formation=posture==='engage'?guards:guards.map(a=>points.has(a.id) && (!castleScreen || pursued.has(a.id))?
        {...a,regroupPoint:points.get(a.id),kiteToScreen:posture!=='regroup'}:a);
      const ownSide=formation.concat(crew,staticAssets);
      let checkedBuilding=false, buildingLost=false;
      function buildingFirstLoss() {
        if (checkedBuilding) return buildingLost;
        checkedBuilding=true;
        if (posture==='regroup' && regroupBuildingLosses.has(key)) {
          buildingLost=regroupBuildingLosses.get(key);
          return buildingLost;
        }
        const options={buildingLossOnly:true,compareRegroup:comparable && posture==='kite'};
        calls++;
        buildingLost=P.simulate(ownSide,opponents,'approach',g.point,{...config,prioritiseBuildings:true},null,options).lostBuilding;
        if(options.compareRegroup && !options.firedWhileRegrouping) regroupBuildingLosses.set(key,buildingLost);
        return buildingLost;
      }
      // Only resolve a building-first attack mid-forecast if its answer can
      // eliminate this alternative right now. Both outcomes otherwise continue.
      const needsBuildingCheck=buildingUnderAttack && crew.length;
      const stillCompetitive=competitive && needsBuildingCheck ? f=>
        competitive(f) && (f.lostBuilding || competitive({...f,lostBuilding:true}) || !buildingFirstLoss()) : competitive;
      const options={canImprove:stillCompetitive,compareRegroup:comparable && posture==='kite'};
      calls++;
      const fight=P.simulate(ownSide,opponents,'approach',g.point,config,null,options);
      if (!fight) return null;
      const lostInOrdinaryFight=fight.lostBuilding;
      if(needsBuildingCheck && !fight.lostBuilding) {
        // The building-first attack can only add a loss. If the optimistic
        // score already loses, this variant cannot affect either decision.
        if (competitive && !competitive(fight)) return null;
        fight.lostBuilding=buildingFirstLoss();
      }
      // Kiting differs from regrouping only when a guard stays to fire. If
      // neither attack forecast took that branch, its result is exact for both.
      if(options.compareRegroup && !options.firedWhileRegrouping &&
          (lostInOrdinaryFight || !buildingUnderAttack || !crew.length || regroupBuildingLosses.has(key))) {
        regroupResults.set(key,fight);
      }
      return fight;
    };
    const cleared=f=>!f.alive[1] && !f.deadWorkers.length && !f.lostBuilding && !f.guardLoss;
    let required=candidates.length, mining=forecast(required);
    if(cleared(mining)){
      let lo=0,hi=required;
      while(lo<hi){
        const mid=Math.floor((lo+hi)/2), f=forecast(mid);
        if(cleared(f)){hi=mid;mining=f;} else lo=mid+1;
      }
      required=lo;
    }
    const selected=candidates.slice(0,required), progress=[];
    let engaging=0,inRange=0;
    for(const a of selected){
      const u=byID[a.id];
      const target=P.target(a,contact,observations);
      if(!target) continue;
      const gap=P.edge(a,target);
      const last=u.getValue('tickOfLastWeaponFired');
      const old=previousPlan?.progress.find(p=>p.id===a.id && p.target===target.id);
      // Confirm that this unit fired on this assignment, or is closing range.
      const fired=old && last>old.last && u.getValue('targetUnit')?.id===target.id;
      if(fired) engaging++;
      if(gap<=a.range) inRange++;
      const since=!old || fired || gap<old.best-0.5 ? now:old.since;
      progress.push({id:a.id,target:target.id,last,best:since===now?gap:old.best,since});
      assigned.add(a.id);S.guardTargets[a.id]=target.id;
      if(a.type==='Archer') {
        result.archers.push({a,target,victim:enemyById.get(target.id),contact,point:g.point,stalled:stalled.has(a.id)});
        continue;
      }
      if(gap<a.minRange || (stalled.has(a.id) && gap>a.range)) {
        const step=gap<a.minRange?{x:a.x+(a.x-target.x),y:a.y+(a.y-target.y)}:target;
        move(u,step);
      } else order('Attack',[u],{unit:enemyById.get(target.id)},2);
    }
    const bows=selected.filter(a=>a.type==='Archer');
    if(bows.length && ground.length) {
      const lead=bows[0];
      let shortest=Infinity,line,screenMine,bestIndex=Infinity;
      const lanes=[];
      for(const base of bases.filter(b=>b.finished && b.mine)) {
        const mine=pos(base.mine), lane={x:(base.x+mine.x)/2,y:(base.y+mine.y)/2};
        const tile=reachableFrom(byID[lead.id],lane.x,lane.y);
        if(!tile || dist(tile,lane)>3) continue;
        lanes.push({tile,mine:base.mine,bound:walkLowerBound(lead,tile),index:lanes.length});
      }
      lanes.sort((a,b)=>a.bound-b.bound || a.index-b.index);
      for(const lane of lanes) {
        if(lane.bound>shortest) break;
        const walk=walkFrom(lead,lane.tile);
        if(walk>=0 && (walk<shortest || (walk===shortest && lane.index<bestIndex))) {
          shortest=walk;bestIndex=lane.index;line=lane.tile;screenMine=lane.mine;
        }
      }
      if(line) {
        const midpoint=previousPlan?.posture==='meet' && previousPlan.meeting?.mine===id(screenMine)?
          previousPlan.meeting:{x:(lead.x+line.x)/2,y:(lead.y+line.y)/2};
        meeting=reachableFrom(byID[lead.id],midpoint.x,midpoint.y);
        if(!meeting || dist(meeting,midpoint)>3) meeting=null;
        else meeting={x:meeting.x,y:meeting.y,mine:id(screenMine)};
        for(const bow of bows) {
          const mine=pos(screenMine);
          const cover=miners.map(w=>workSites[w.id] || w).filter(w=>dist(w,mine)<8)
            .sort((a,b)=>dist(a,bow)-dist(b,bow))[0];
          let retreat=line;
          if(cover) {
            const foe=ground.reduce((a,b)=>dist(a,cover)<dist(b,cover)?a:b);
            const length=Math.max(0.1,dist(foe,cover));
            retreat={x:cover.x+2*(cover.x-foe.x)/length,y:cover.y+2*(cover.y-foe.y)/length};
          }
          for(const [destination,points] of [[retreat,fallbackPoints],[meeting,meetingPoints]]) {
            if(!destination) continue;
            const tile=reachableFrom(byID[bow.id],destination.x,destination.y);
            if(tile && dist(tile,destination)<=2) points.set(bow.id,tile);
            else if(points===fallbackPoints) {
              const fallback=reachableFrom(byID[bow.id],line.x,line.y);
              if(fallback && dist(fallback,line)<=2) points.set(bow.id,fallback);
            }
          }
        }
        if(meeting && meetingPoints.size) {
          const reachableWorkers=workers.filter(w=>canHelp(id(w)) && !usedWorkers[id(w)] && id(w)!==S.scoutId &&
            (S.jobMines[id(w)]===id(screenMine) || dist(pos(w),pos(screenMine))<8) &&
            !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') &&
            !groups.some(other=>other!==g && other.workers.some(a=>a.id===id(w))))
            .map(w=>ownSnapshots[id(w)]).filter(a=>scope.isReachable(Math.ceil(a.x),Math.ceil(a.y),meeting.x,meeting.y))
            .map(a=>({a,bound:walkLowerBound(a,meeting)}))
            .sort((a,b)=>a.bound-b.bound || a.a.id-b.a.id);
          const nearest=[];
          for(const {a,bound} of reachableWorkers) {
            if(nearest.length===4 && bound>nearest[3].walk) break;
            if(a.speed>0 && bound>a.speed*config.horizonTicks/20) continue;
            const walk=walkFrom(a,meeting);
            if(!(walk>=0 && walk/a.speed<=config.horizonTicks/20)) continue;
            nearest.push({a,walk});
            nearest.sort((a,b)=>a.walk-b.walk || a.a.id-b.a.id);
            if(nearest.length>4) nearest.pop();
          }
          helpers=nearest.map(v=>v.a);
        }
        if(helpers.some(a=>!miners.includes(a))) mining=forecast(required);
      }
    }
    let evading=0;
    const reliefAtNatural=a=>{
      const site=buildersAtSite.get(a.id);
      if(!site || site.getTypeName()!=='Castle')return false;
      if(contact.every(e=>e.type==='Wolf') || id(site)===S.naturalCrew?.castle)
        return !contact.some(e=>e.targetId===a.id && (e.type!=='Wolf' || wolfNearBuilder(e,a)));
      return false;
    };
    const wolfOnly=contact.every(e=>e.type==='Wolf');
    const available=a=>(!wolfOnly || canHelp(a.id)) && !usedWorkers[a.id] && !reliefAtNatural(a) && (buildersAtSite.has(a.id) ||
      !/^Build |^Repair$/.test(byID[a.id].getCurrentOrderName()||''));
    const eligible=miners.filter(available);
    const prior=new Set(previousPlan?.fighters || []);
    const crewChanges=fighters=>fighters.filter(w=>!prior.has(w)).length+
      [...prior].filter(w=>!fighters.includes(w)).length;
    // Value a lost miner's replacement time separately from its combat damage.
    const score=(fight,fighters,escapes)=>fight.losses[0]-fight.losses[1]+
      50*fight.deadWorkers.length+fight.guardLoss+200*Number(fight.lostBuilding)+20*fight.alive[1]+
      fight.workerSeconds*0.8+(castleScreen?fight.archerDamage*3:0)+escapes.size*3+crewChanges(fighters)*2;
    let plan={fighters:[],escapes:new Map(),fight:mining,posture:'engage'};
    let best=score(mining,[],plan.escapes);
    let nextRank=0, bestRank=-1;
    const alternatives={engage:best};
    // When a comparable standing army is available, pay for a pull with prevented losses.
    const ownStrength=candidates.reduce((sum,u)=>sum+P.power(u),0);
    const raidStrength=opponents.reduce((sum,u)=>sum+P.power(u),0);
    const established=bases.filter(b=>b.finished && b.mine && workers.some(w=>S.jobs[id(w)]===b.id)).length>=3;
    const wolfProbe=contact.every(e=>e.type==="Wolf") && !contact.some(e=>{const target=ownSnapshots[e.targetId];return target && P.edge(target,e)<=e.range+1.5;});
    const fundedDefense=(established || wolfProbe) && ownStrength>=raidStrength && candidates.some(u=>u.type==='Archer');
    if(fundedDefense)result.miningLines.push(g.point);
    const guardInvestment=candidates.slice(0,required).reduce((sum,a)=>sum+a.cost,0);
    const beaten=mining.guardLoss*2>=guardInvestment && mining.losses[0]>mining.losses[1];
    const pullRuledOut=!mining.deadWorkers.length && !mining.lostBuilding &&
      ((wolfProbe && !mining.guardLoss) || (fundedDefense && !beaten));
    function consider(fighters,escapes,posture='engage',rank=nextRank++) {
      if(fighters.length && pullRuledOut)return;
      function paysForPull(fight) {
        if(!fundedDefense || !fighters.length)return true;
        const saved=50*(mining.deadWorkers.length-fight.deadWorkers.length)+mining.guardLoss-fight.guardLoss+
          200*(Number(mining.lostBuilding)-Number(fight.lostBuilding));
        return saved>.8*Math.max(0,fight.workerSeconds-mining.workerSeconds);
      }
      const competitive=fight=>{
        if(!paysForPull(fight)) return false;
        const cost=score(fight,fighters,escapes);
        return alternatives[posture]===undefined || cost<alternatives[posture] ||
          cost<best || (cost===best && rank<bestRank);
      };
      const fight=forecast(required,fighters,escapes,posture,competitive);
      if(!fight || !paysForPull(fight))return;
      const cost=score(fight,fighters,escapes);
      if(alternatives[posture]===undefined || cost<alternatives[posture]) alternatives[posture]=cost;
      if((cost<best || (cost===best && rank<bestRank)) && (!cleared(mining) || ((!fighters.length || castle && !castle.finished && opponents.every(e=>e.range<=1)) && castleScreen && mining.archerDamage>0))){best=cost;bestRank=rank;plan={fighters,escapes,fight,posture};}
    }
    if(fallbackPoints.size) {
      consider([],new Map(),'kite');
      consider([],new Map(),'regroup');
    }
    for(let n=1;n<=helpers.length;n++) consider(helpers.slice(0,n).map(a=>a.id),new Map(),'meet');
    if(!cleared(mining) && eligible.length) {
      const none=new Map(),ids=eligible.map(a=>a.id);
      if(ground.length) {
        // Exhaust small fights; sample larger pulls at fixed intervals.
        const stride=ids.length<=8?1:3;
        const counts=[];
        for(let n=1;n<ids.length;n+=stride) counts.push(n);
        counts.push(ids.length);
        for(const posture of fallbackPoints.size?['engage','kite','regroup']:['engage']) {
          const firstRank=nextRank;
          nextRank+=counts.length;
          // An early strong incumbent tightens the bounds on the other pulls.
          // Keep the original increasing-count rank for exact score ties.
          const previousCount=previousPlan?.posture===posture ? previousPlan.fighters?.length : 0;
          const order=new Set([previousCount,ids.length,...counts]);
          for(const n of order) {
            const index=counts.indexOf(n);
            if(index>=0) consider(ids.slice(0,n),none,posture,firstRank+index);
          }
        }
      }
      const routes=new Map();
      for(const a of eligible){
        const route=workerEscapeRoute(byID[a.id],contact);
        if(route) routes.set(a.id,route);
      }
      if(!ground.length){
        for(const id of mining.deadWorkers) if(routes.has(id)) plan.escapes.set(id,routes.get(id));
      } else {
        const fighting=plan.fighters;
        const exposed=eligible.find(a=>plan.fight.deadWorkers.includes(a.id) && routes.has(a.id));
        if(exposed) consider(fighting.filter(i=>i!==exposed.id),new Map([[exposed.id,routes.get(exposed.id)]]),plan.posture);
        if(routes.size && miners.length===g.workers.length) consider([],routes);
      }
    }
    for(const a of bows) if(fallbackPoints.has(a.id)){
      const choice=castleScreen && !pursued.has(a.id)?'engage':plan.posture;
      S.guardForecasts[a.id]={choice,point:choice==='meet'?meetingPoints.get(a.id):choice==='engage'?null:fallbackPoints.get(a.id)};
    }
    let mode='mine';
    if(plan.fighters.length) mode='assist';
    else if(plan.escapes.size) mode=ground.length && plan.escapes.size===g.workers.length?'withdraw':'evade';
    for(const a of eligible) {
      if(buildersAtSite.has(a.id) && (plan.fighters.includes(a.id) || plan.escapes.has(a.id))) {
        replaceBuilder(buildersAtSite.get(a.id),a.id);
      }
    }
    for(const a of g.workers.concat(helpers.filter(a=>!g.workers.includes(a) && plan.fighters.includes(a.id)))) {
      const w=byID[a.id];
      managedWorkers.add(a.id);
      if(!available(a)) continue;
      if(contact.every(e=>e.type==="Wolf") && contactMine(w))continue;
      if(plan.fighters.includes(a.id)) {
        const foe=P.target(a,ground,observations);
        if(foe){
          workSites[a.id] ||= pos(w);
          if(plan.posture==='meet' && dist(a,meeting)>1) {
            move(w,meeting);
            usedWorkers[a.id]=true;
            continue;
          }
          result.assisting.add(a.id);
          order('Attack',[w],{unit:enemyById.get(foe.id)},2);
          usedWorkers[a.id]=true;
          continue;
        }
      }
      const route=plan.escapes.get(a.id);
      if(route){
        if(route.mine){
          order('Mine',[w],{unit:route.mine},2);
          const base=safeBases.find(b=>b.mine && id(b.mine)===id(route.mine));
          if(base) {S.jobs[a.id]=base.id;S.jobMines[a.id]=id(route.mine);}
          else delete S.jobMines[a.id];
        } else order('Move',[w],route.point,2);
        usedWorkers[a.id]=true;S.evacuatingWorkers[a.id]=now;evading++;
      }
    }
    if(cleared(mining)) for(const foe of contact)result.coveredContacts.add(foe.id);
    if(cleared(mining) && inRange>=required)for(const foe of contact)result.confirmedContacts.add(foe.id);
    S.stats.predictionCalls+=calls;
    S.assetDefence[Math.min(...contact.map(e=>e.id))]={required,sufficient:cleared(mining),calls,guards:progress.map(p=>p.id),
      inRange,engaging,progress,mode,evading,alternatives,meeting,meetingCandidates:helpers.length,posture:plan.posture,fighters:plan.fighters,workers:g.workers.map(a=>a.id),miningDeaths:mining.deadWorkers,assistDeaths:plan.fight.deadWorkers};
  }
  return result;
}

function escapeMine(w,threats) {
  const a=ownSnapshots[id(w)];
  const clearance=p=>Math.min(...threats.map(e=>dist(p,e)-e.range));
  const options=mines.filter(m=>mineAvailable(m)).map(m=>{
    const p=pos(m),length=Math.max(1,dist(a,p));
    const step={x:a.x+(p.x-a.x)*Math.min(1,3/length),y:a.y+(p.y-a.y)*Math.min(1,3/length)};
    return {m,p,length,gain:clearance(step)-clearance(a)};
  }).filter(o=>o.length>3 && o.gain>0.1 && clearance(o.p)>clearance(a)+2)
    .sort((l,r)=>Number(!safeBases.some(b=>b.mine && id(b.mine)===id(l.m)))-Number(!safeBases.some(b=>b.mine && id(b.mine)===id(r.m))) ||
      l.length-r.length || id(l.m)-id(r.m));
  for(const o of options){
    const p=reachableFrom(w,o.p.x,o.p.y);
    if(!p || dist(p,o.p)>4) continue;
    return o.m;
  }
  return null;
}

function workerEscapeRoute(w,threats) {
  const a=ownSnapshots[id(w)],mine=escapeMine(w,threats);
  if(mine) return {point:pos(mine),mine};
  const clearance=p=>Math.min(...threats.map(e=>dist(p,e)-e.range));
  const points=[[1,0],[-1,0],[0,1],[0,-1],[0.7,0.7],[-0.7,0.7],[0.7,-0.7],[-0.7,-0.7]]
    .map(([x,y])=>reachableFrom(w,a.x+10*x,a.y+10*y)).filter(p=>p && clearance(p)>clearance(a)+1)
    .sort((l,r)=>clearance(r)-clearance(l)||l.x-r.x||l.y-r.y);
  return points.length?{point:points[0]}:null;
}

// Shared by Mech and the Archer opening. Expansion surveys keep their own scout.
// Only live sightings count. Remembered enemies must not reset the clock.
function scoutQuietFront(hold=false){
  const intel=S.armyIntel ||= {lastContact:now,next:now,missions:0};
  const contacts=visible.filter(e=>!e.building && e.type!=='Worker' && e.damage>0);
  if(contacts.length){
    intel.lastContact=now;
    intel.composition={};
    for(const e of contacts)intel.composition[e.type]=(intel.composition[e.type]||0)+1;
  }
  const defending=!attacking && !S.launched && !emergency && !raided;
  let unit=byID[intel.id];
  if(intel.id!=null && (!unit || assetGuards.has(intel.id) || forwardMembers.has(intel.id) ||
      S.wallSeats[intel.id] || intel.id===S.scoutId || committed[intel.id])){
    delete intel.id;intel.next=now+20;return;
  }
  if(!unit){
    if(hold || S.scoutId!=null || !defending || now-intel.lastContact<20 || now<intel.next || S.returningScout ||
       !enemyStarts.length || S.squads.main?.state==='retreat')return;
    const available=army.filter(u=>u.getTypeName()==='Archer' && id(u)!==S.scoutId &&
      !assetGuards.has(id(u)) && !forwardMembers.has(id(u)) && !S.wallSeats[id(u)] &&
      !mainRaiderGuards.has(id(u)) && !committed[id(u)] && !S.guardTargets?.[id(u)] &&
      (!S.assignment[id(u)] || ['main','reserve'].includes(S.assignment[id(u)])));
    if(available.length<4)return;
    const target=enemyStarts[intel.missions%enemyStarts.length];
    unit=available.filter(u=>u.getCurrentHP()>=u.getEffectiveValue('hp')*.9)
      .sort((a,b)=>dist(pos(a),target)-dist(pos(b),target)||id(a)-id(b))[0];
    if(!unit)return;
    intel.id=id(unit);intel.departed=now;intel.target=target;intel.missions++;
    intel.returning=false;delete S.orders[intel.id];
  }
  const p=pos(unit);
  if(!intel.returning && (!defending || contacts.length || now-intel.departed>=55 ||
      dist(p,intel.target)<6 || unit.getCurrentHP()<unit.getEffectiveValue('hp')*.9 ||
      visible.some(e=>e.building && (e.type==='Dragons Lair' || e.damage>0) && dist(p,e)<12))){
    intel.returning=true;intel.turn=now;intel.next=now+20;
  }
  const anchor=bases.filter(b=>b.finished).sort((a,b)=>dist(a,p)-dist(b,p)||a.id-b.id)[0]||home;
  if(intel.returning && (dist(p,anchor)<8 || now-intel.turn>55)){
    delete intel.id;return;
  }
  const dest=intel.returning?anchor:intel.target;
  if(intel.departed===now || intel.turn===now || unit.getCurrentOrderName()!=='Move'){
    const q=reachableFrom(unit,dest.x,dest.y);
    if(q)scope.order('Move',[unit],q);
  }
}

// Four-connected traversal has the same reachability as the engine's grid:
// a diagonal step requires both adjacent orthogonal cells to be open.
function checkOpeningWall(mine,worker) {
  const origin=mine.getBuildPosition(), width=mapIntel.width, height=mapIntel.height;
  if(width*height>150000) return null;
  const stride=width+2, index=(x,y)=>y*stride+x;
  const grid=new Uint8Array(stride*(height+2)), visits=new Int32Array(grid.length);
  const queue=new Int32Array(grid.length), directions=[1,-1,stride,-stride];
  const parent=new Int32Array(grid.length); let stamp=0;
  for(let y=1;y<=height;y++) for(let x=1;x<=width;x++) grid[index(x,y)]=scope.positionIsPathable(x,y);
  const open=(i,wide)=>grid[i] && (!wide || (grid[i+1] && grid[i+stride] && grid[i+stride+1]));
  function nearest(x,y,accept) {
    let best=0,score=Infinity;
    for(let i=0;i<grid.length;i++) if(accept(i)){
      const d=(i%stride-x)**2+(Math.floor(i/stride)-y)**2;
      if(d<score){best=i;score=d;}
    }
    return best;
  }
  function flood(from,wide,target) {
    stamp++;
    if(!from || !open(from,wide))return false;
    let end=1; queue[0]=from; visits[from]=stamp;
    for(let j=0;j<end;j++) {
      if(queue[j]===target)return true;
      for(const step of directions){
        const next=queue[j]+step;
        if(visits[next]!==stamp && open(next,wide)){queue[end++]=next;visits[next]=stamp;parent[next]=queue[j];}
      }
    }
    return false;
  }
  const main=nearest(home.x,home.y,i=>open(i,true));
  flood(main,true,0);
  const field=nearest(width/2,height/2,i=>visits[i]===stamp && open(i,true));
  if(!field || !main || field===main)return null;
  const approaches=enemyStarts.map(p=>nearest(p.x,p.y,i=>grid[i]));
  if(!approaches.length)return null;
  const enemyExits=enemyStarts.map(p=>nearest(p.x,p.y,i=>open(i,true)));
  const sizes=['house','barracks','castle'].map(type=>scope.getTypeFieldValue(type,'size'));
  const cache=new Map(), mineX=origin.x+1,mineY=origin.y+1;
  const mineLevel=scope.getHeightLevel(mineX,mineY);
  function pad(x,y,type,size){
    const key=type+','+x+','+y;
    if(cache.has(key))return cache.get(key);
    let result=null;
    if(x>=2 && y>=2 && x+size<=width && y+size<=height && scope.canBuildAt(x,y,type)){
      const cells=[];
      for(let dx=0;dx<size;dx++)for(let dy=0;dy<size;dy++)cells.push(index(x+dx,y+dy));
      if(cells.every(i=>grid[i]))result={x,y,size,cells};
    }
    cache.set(key,result);return result;
  }
  function touching(b,type,size){
    const pads=[];
    function add(x,y){const p=pad(x,y,type,size);if(p)pads.push(p);}
    for(let d=1-size;d<b.size;d++){
      add(b.x+d,b.y-size);add(b.x+d,b.y+b.size);
      add(b.x-size,b.y+d);add(b.x+b.size,b.y+d);
    }
    return pads;
  }
  const bounds=Math.ceil(scope.getMineDistance()+4+sizes[2]);
  const castles=[];
  for(let x=mineX-bounds;x<=mineX+bounds;x++)for(let y=mineY-bounds;y<=mineY+bounds;y++){
    const cx=x+(sizes[2]-1)/2,cy=y+(sizes[2]-1)/2;
    const gap=Math.hypot(cx-mineX,cy-mineY);
    if(gap>scope.getMineDistance()+4 || scope.getHeightLevel(cx,cy)!==mineLevel)continue;
    const c=pad(x,y,'castle',sizes[2]);if(c)castles.push({...c,gap,cx,cy});
  }
  castles.sort((a,b)=>a.gap-b.gap || dist(a,home)-dist(b,home));
  // Test full walls first. In the second pass the only extra opening allowed
  // is on the mine side of the wall, at any distance from the mine.
  for(const kind of ['full','one-side']){
   let best=null,bestCost=-1,bestGap=Infinity;
   for(const c of castles){
    // Castle sites are ordered by mining distance. Rank walls at the closest viable distance.
    if(c.gap>bestGap)break;
    const lane=[],vx=mineX-c.cx,vy=mineY-c.cy;
    for(let x=Math.max(1,Math.min(c.x,mineX)-2);x<=Math.min(width,Math.max(c.x+c.size,mineX)+2);x++)
      for(let y=Math.max(1,Math.min(c.y,mineY)-2);y<=Math.min(height,Math.max(c.y+c.size,mineY)+2);y++){
        const t=((x-c.cx)*vx+(y-c.cy)*vy)/(c.gap*c.gap),i=index(x,y);
        if(grid[i]&&t>0&&t<1&&Math.hypot(x-c.cx-t*vx,y-c.cy-t*vy)<=1.5)lane.push(i);
      }
    // Reserve all open ground across the facing edges, including the existing
    // three-tile mining lane. A legal building footprint can still block mining.
    const back=[];
    if(kind==='one-side'){
      // Temporarily close only the mine-facing exit to the map edge. A Wolf
      // reaching the main even then can still enter around the building side.
      const scale=Math.max(Math.abs(vx),Math.abs(vy));
      for(let step=1;;step++){
        const x=Math.round(mineX+step*vx/scale),y=Math.round(mineY+step*vy/scale);
        if(x<1||x>width||y<1||y>height)break;
        const i=index(x,y);if(grid[i])back.push(i);
      }
    }    const haul=new Set(lane);
    const right=c.x+c.size-1,bottom=c.y+c.size-1;
    const mx0=origin.x,my0=origin.y,mx1=mx0+2,my1=my0+2;
    function reserve(x0,x1,y0,y1){
      for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++)haul.add(index(x,y));
    }
    if(right<mx0 || mx1<c.x)
      reserve(Math.min(right,mx1)+1,Math.max(c.x,mx0)-1,Math.max(c.y,my0),Math.min(bottom,my1));
    if(bottom<my0 || my1<c.y)
      reserve(Math.max(c.x,mx0),Math.min(right,mx1),Math.min(bottom,my1)+1,Math.max(c.y,my0)-1);
    // Generate all legal adjoining pads on the original terrain, before masking.
    const pairs=touching(c,'barracks',sizes[1]).map(b=>({b,houses:touching(b,'house',sizes[0]).filter(h=>
      h.x+h.size<=c.x||h.y+h.size<=c.y||c.x+c.size<=h.x||c.y+c.size<=h.y)}));
    for(const {b,houses} of pairs){
      if(b.cells.some(i=>haul.has(i)))continue;
      const blocked=new Set([...c.cells,...b.cells,...lane,...back]);
      for(const i of blocked)grid[i]=0;
      // Any House that misses an existing bypass leaves that exact path open.
      const bypass=new Set();
      if(flood(main,false,field))for(let i=field;i!==main;i=parent[i])bypass.add(i);
      for(const h of houses){
        if(h.cells.some(i=>haul.has(i)))continue;
        if(bypass.size&&!h.cells.some(i=>bypass.has(i)))continue;
        for(const i of h.cells)grid[i]=0;
        const leaks=flood(main,false,field)||approaches.some(i=>visits[i]===stamp);
        const pockets=[];
        if(!leaks)for(let dx=-1;dx<=b.size;dx++)for(let dy=-1;dy<=b.size;dy++){
          const i=index(b.x+dx,b.y+dy);if(grid[i]&&visits[i]===stamp)pockets.push(i);
        }
        if(pockets.length>=2){
          // Save firing tiles from the home flood while the crossing is closed.
          const cover=[];
          const builderSeats=[];
          for(let x=c.x-1;x<=c.x+c.size;x++)for(let y=c.y-1;y<=c.y+c.size;y++){
            const i=index(x,y);
            if(grid[i] && visits[i]===stamp && !haul.has(i))builderSeats.push({x:x-.5,y:y-.5});
          }
          const crossing={x:(c.cx+mineX)/2-.5,y:(c.cy+mineY)/2-.5};
          for(let x=Math.floor(crossing.x)-6;x<=crossing.x+7;x++)for(let y=Math.floor(crossing.y)-6;y<=crossing.y+7;y++){
            const cell=index(x,y),p={x:x-.5,y:y-.5};
            if(visits[cell]===stamp && grid[cell] && !haul.has(cell) && dist(p,crossing)<=5.3)
              cover.push(p);
          }
          const barracksX=b.x+.5,barracksY=b.y+.5;
          cover.sort((a,b)=>Math.abs(dist(a,crossing)-3.8)-Math.abs(dist(b,crossing)-3.8) ||
            dist(a,{x:barracksX,y:barracksY})-dist(b,{x:barracksX,y:barracksY}) || a.x-b.x || a.y-b.y);
          const unmask=cells=>{
            for(const i of cells)if(!c.cells.includes(i)&&!b.cells.includes(i)&&!h.cells.includes(i))grid[i]=1;
          };
          unmask(back);
          for(const i of lane)if(!c.cells.includes(i)&&!b.cells.includes(i)&&!h.cells.includes(i))grid[i]=1;
          flood(main,true,0);
          // A complete 2x2 footprint must fit inside the worker crossing and
          // share the connected wide route from our main to the enemy approach.
          const wide=visits[field]===stamp && enemyExits.every(i=>visits[i]===stamp) &&
            lane.some(i=>visits[i]===stamp && [i,i+1,i+stride,i+stride+1].every(j=>haul.has(j)&&grid[j]));
          flood(main,false,0);
          const open=approaches.every(i=>visits[i]===stamp);
          // Among legal walls prefer the longest Wolf route from the nearest enemy approach.
          let cost=Infinity;
          if(wide&&open)for(const enemy of approaches){
            let steps=0;
            for(let i=enemy;i!==main;i=parent[i])steps++;
            cost=Math.min(cost,steps);
          }
          for(const i of back)grid[i]=0;
          for(const i of lane)grid[i]=0;
          if(wide&&open&&cost>bestCost){
            const edge=reachableFrom(worker,h.x-1,h.y-1);
            if(edge&&dist(edge,h)<=4){
              const xy=p=>({x:p.x,y:p.y}),i=pockets[0];
              bestGap=c.gap;
              bestCost=cost;
              best={kind,cost,cover,builderSeats,House:xy(h),Barracks:xy(b),Castle:xy(c),pocket:{x:i%stride-.5,y:Math.floor(i/stride)-.5}};
            }
          }
        }
        for(const i of h.cells)if(!blocked.has(i))grid[i]=1;
      }
      for(const i of blocked)grid[i]=1;
    }
   }
   if(best)return best;
  }
  return null;
}

// Even without a wall, give the builder a concrete footprint to reveal.
function openingCastleSpot(mine,worker,skip,barracks) {
  const p=pos(mine),size=scope.getTypeFieldValue('castle','size'),level=scope.getHeightLevel(p.x,p.y);
  const barracksSize=scope.getTypeFieldValue('barracks','size');
  let best=null,score=Infinity,connected=false;
  const radius=Math.ceil(scope.getMineDistance())+7;
  for(let x=Math.max(2,Math.floor(p.x)-radius);x<=Math.min(mapIntel.width-size,Math.ceil(p.x)+radius);x++){
    for(let y=Math.max(2,Math.floor(p.y)-radius);y<=Math.min(mapIntel.height-size,Math.ceil(p.y)+radius);y++){
      const center={x:x-1+size/2,y:y-1+size/2},d=dist(center,p);
      const touches=barracks && d<=scope.getMineDistance()+4 && (
        ((x+size===barracks.x || barracks.x+barracksSize===x) && y<barracks.y+barracksSize && barracks.y<y+size) ||
        ((y+size===barracks.y || barracks.y+barracksSize===y) && x<barracks.x+barracksSize && barracks.x<x+size));
      const rank=d+.04*dist(center,home);
      if((connected && !touches) || (!!touches===connected && rank>=score) ||
         skip?.has(x+','+y) || scope.getHeightLevel(center.x,center.y)!==level ||
         !scope.canBuildAt(x,y,'castle') || crowdsRamp(x,y,size))continue;
      const edge=reachableFrom(worker,x-1,y-1),mineEdge=reachableFrom(worker,p.x,p.y);
      if(!edge||dist(edge,{x,y})>4||!mineEdge||dist(mineEdge,p)>4)continue;
      const walk=scope.getGroundDistance(edge.x,edge.y,mineEdge.x,mineEdge.y);
      if(walk<=0||walk>18)continue;
      best={x,y};score=rank;connected=!!touches;
    }
  }
  return best;
}

function planNaturalOpening() {
  const worker=workers.find(onWalkableField);
  if(!worker)return;
  const choices=expansionMines.filter(m=>dist(pos(m),home)>=14 && homeSideMine(m));
  const costs=mineRouteCosts(worker,choices.map(pos));
  const route=m=>costs[m.getX()+','+m.getY()]??Infinity;
  const mine=choices.filter(m=>Number.isFinite(route(m))).sort((a,b)=>route(a)-route(b)||id(a)-id(b))[0];
  if(!mine)return null;
  const wall=checkOpeningWall(mine,worker);
  return {mine:id(mine),wall,castle:wall?.Castle || openingCastleSpot(mine,worker),completed:{},skipped:new Set()};
}

function abandonOpeningSite(plan,type) {
  if(type==='Castle' && plan.castle)plan.skipped.add(plan.castle.x+','+plan.castle.y);
  if(type==='Castle' && plan.wall) plan.fallbackWall=plan.wall;
  plan.wall=null;
  delete plan.survey;
  const mine=mines.find(m=>id(m)===plan.mine),worker=workers.find(onWalkableField);
  plan.castle=mine && worker ? openingCastleSpot(mine,worker,plan.skipped,plan.fallbackWall?.Barracks) : null;
}

// The House and Barracks can still shelter Archers after the Castle shifts.
// Keep only home-side firing tiles that serve the actual mine crossing.
function offsetCastlePocket(plan,wall,castle){
  const mine=mines.find(m=>id(m)===plan.mine);
  if(!mine || !['House','Barracks'].every(type=>typed(type).some(b=>{
    const p=b.getBuildPosition();
    return p.x===wall[type].x && p.y===wall[type].y;
  })))return null;
  const center=pos(castle),gold=pos(mine),dx=gold.x-center.x,dy=gold.y-center.y;
  const crossing={x:center.x+dx/2,y:center.y+dy/2};
  const main=byID[S.startingCastleId],pad=main?.getBuildPosition();
  if(!pad)return null;
  const size=main.getFieldValue('size'),exits=[];
  for(let i=0;i<size;i++)
    exits.push([pad.x-1,pad.y+i],[pad.x+size,pad.y+i],[pad.x+i,pad.y-1],[pad.x+i,pad.y+size]);
  const cover=wall.cover.filter(q=>{
    const x=Math.ceil(q.x),y=Math.ceil(q.y);
    const t=Math.max(0,Math.min(1,((q.x-center.x)*dx+(q.y-center.y)*dy)/(dx*dx+dy*dy||1)));
    return dist(q,crossing)<=5.3 && Math.hypot(q.x-center.x-t*dx,q.y-center.y-t*dy)>1.5 &&
      scope.positionIsPathable(x,y) && exits.some(([sx,sy])=>scope.isReachable(sx,sy,x,y));
  });
  if(!cover.length)return null;
  const pocket=cover.reduce((best,q)=>dist(q,wall.pocket)<dist(best,wall.pocket)?q:best);
  return {kind:'offset',House:wall.House,Barracks:wall.Barracks,Castle:castle.getBuildPosition(),cover,pocket};
}

// Each rule is read when its consumer runs. Missions precede phase advancement.
function regularOpening() {
  return {
    postOpening() { return S.phase>=4 || done('Castle').length>=3; },
    fourthMineReady() {
      // Enough siege to cover the front and the expansion, or established economic tech.
      const covered=S.filledThreeBases &&
        army.filter(u=>u.getTypeName()==='Catapult').length>=2*C.attackMinCatapults;
      return covered || done('Castle').length>=4 ||
        (S.economicTech && started('Forge','Damage') && started('Armory','Archer Range'));
    },
    firstNatural() { return !S.proxyOpening && S.phase<=1 && typed('Barracks').length<=1 && !S.retakeNatural && !(C.emergencySecondBarracks && S.rushDefenseUntil>now); },
    preparingSiege() {
      return S.phase===3 && typed('Castle').length===2 && done('Workshop').length>0 &&
        !army.some(u=>u.getTypeName()==='Catapult') &&
        !done('Workshop').some(b=>b.getUnitTypeNameInProductionQueAt(1)==='Catapult');
    },
    allowEarlyWorkshop: true,
    phaseComplete() {
      switch(S.phase) {
        case 0: return done('Barracks').length>=1;
        case 1: return done('Castle').length>=2;
        case 2: return done('Workshop').length>=1&&done('Barracks').length>=2;
        case 3: return done('Castle').length>=3;
      }
    },
    buildingTargets() {
      return {
        Castle: postOpening ? Math.max(3,bases.length+Number(startMiningBase)) : S.phase>=3 ? 3 : S.phase>=1 ? 2 : 1,
        Barracks: S.phase>=4 ? C.threeBaseBarracks : S.phase>=2 ? 2 : 1,
        Workshop: Number(S.phase>=2)
      };
    },
    prepareExpansion() {
      const natural=bases.length===1 && S.phase===1 && workers.length>=10 && (S.proxyOpening ? army.length>=8 : budget>=cost('Castle')/2);
      const third=bases.length===2 && S.phase===3 && workers.length>=C.expansionMinWorkers[2] &&
        army.length>=C.archersPerCatapult && army.some(u=>u.getTypeName()==='Catapult');
      const fourth=bases.length===3 && startMiningBase;
      return natural || third || fourth;
    },
    naturalReady(workerCount,archers,savingForFirstNatural) {
      return S.phase===1 && typed('Castle').length===1 && done('Barracks').length && workerCount>=(savingForFirstNatural?10:C.workersPerMine) && (!S.proxyOpening || archers>=8);
    },
    thirdReady(archers,cats) {
      return S.phase===3 && bases.length===2 && workers.length>=C.expansionMinWorkers[2] &&
        now>=C.expansionMinSeconds[2] && archers>=C.archersPerCatapult && cats>=1;
    },
    constructionBlock(workerCount,archers,savingForFirstNatural,preparingThird) {
      const n=typed('Castle').length;
      if(savingForFirstNatural && workerCount<10) return 'preparing ten Workers';
      if(preparingThird) return 'first Catapult before third base';
      if (workers.length<C.expansionMinWorkers[Math.min(n,3)] || now<C.expansionMinSeconds[Math.min(n,3)]) return 'expansion worker/time readiness';
      // First Barracks must finish before base two; Workshop/rax two before base three.
      if ((n===1&&!done('Barracks').length)||(n===2&&(!done('Workshop').length||done('Barracks').length<2))) return blocking || 'waiting for expansion production buildings';
      return false;
    }
  };
}

// The opening owns timing and targets. Mining, escort, placement, recovery and
// the command budget all continue to run in the normal update.
function twoBarracksArchers() {
  const progress=S.archerOpening;
  if(progress.trained.length<10) {
    for(const u of army) {
      if(u.getTypeName()==='Archer' && u.getOrigin()==='trained' && !progress.trained.includes(id(u)))
        progress.trained.push(id(u));
      if(progress.trained.length===10) break;
    }
  }
  const naturalReady=()=>bases.length===1 && progress.trained.length>=10;
  const thirdReady=()=>bases.length===2 && bases.every(b=>b.finished) && workers.length>=20;
  return {
    postOpening: ()=>false,
    fourthMineReady: ()=>false,
    firstNatural: ()=>false,
    preparingSiege: ()=>false,
    allowEarlyWorkshop: false,
    phaseNames: ['two Barracks','ten Archers and second base','20 Workers and third base','Workshop'],
    phaseComplete() {
      switch(S.phase) {
        case 0: return done('Barracks').length>=2;
        case 1: return done('Castle').length>=2;
        case 2: return done('Castle').length>=3;
        case 3: return done('Castle').length>=3 && done('Barracks').length>=2 && done('Workshop').length>=1;
      }
    },
    buildingTargets() {
      return {Castle:S.phase>=2 ? 3 : S.phase>=1 ? 2 : 1, Barracks:2, Workshop:Number(S.phase>=3)};
    },
    prepareExpansion() {
      return S.phase>=1 && (naturalReady() || thirdReady()) && (!S.proxyOpening || army.length>=8);
    },
    naturalReady, thirdReady,
    constructionBlock() {
      if(bases.length===1 && !naturalReady()) return 'waiting for ten trained Archers';
      if(bases.length===2 && !thirdReady()) return 'waiting for two bases and 20 Workers';
      return false;
    },
    pressureTarget(available) {
      if(bases.length===1 && !naturalReady() && available.length>=4 && !emergency && !raided)
        return enemyStarts[0];
    }
  };
}

// One Castle, two Barracks. Keep this opening separate from the Archer/Catapult plan.
function runRaiderOpening() {
  const castles = done('Castle');
  const workerCount = workers.length + castles.filter(b => b.getRemainingBuildTime() >= 0).length;
  const houses = typed('House');
  const barracks = typed('Barracks');
  const {militia,workerDefense} = defendWorkers();
  directGuardArchers(militia);
  Object.assign(usedWorkers,militia);
  const mine = safeBases[0]?.mine;
  if (mine) {
    for (const w of workers) {
      if (!usedWorkers[id(w)] && !/^(Mine|Build |Repair)/.test(w.getCurrentOrderName() || ''))
        order('Mine', [w], {unit:mine}, 1);
    }
  }
  function produce(b, type) {
    const required = scope.getTypeFieldValue(type.toLowerCase(), 'supply');
    if (b.getRemainingBuildTime() >= 0) return;
    if (budget - reserved < cost(type) || supply + required > Math.min(capacity, cap)) {
      if(!productionBlock) productionBlock=type+' waiting: '+(budget-reserved<cost(type) ?
        Math.max(0,budget-reserved)+'/'+cost(type)+' spendable gold.' : 'insufficient free supply.');
      return;
    }
    purchases.push(type);
    scope.order('Train ' + type, [b]);
    budget -= cost(type);
    supply += required;
  }
  if (!houses.length || (capacity - supply <= 5 && capacity < cap &&
      barracks.length && houses.every(b => !b.isUnderConstruction()))) {
    ensure('House', houses.length + 1);
  }
  // Keep the initial economy growing, then fund both production buildings.
  if (workerCount < 10) for (const b of castles) produce(b, 'Worker');
  if (barracks.length < 2) ensure('Barracks', 2);
  if (!S.raiderTransition) {
    const evidence = enemyBuildings.find(b => b.getTypeName() === 'Barracks') ||
      enemyWrappers.find(u => (u.getEffectiveValue('isFlying') && u.getEffectiveValue('canAttackGround')) || u.getFieldValue('isMechanical') ||
        ['Soldier', 'Archer', 'Raider', 'Mage'].includes(u.getTypeName()));
    if (evidence) S.raiderTransition = {time: now, type: evidence.getTypeName()};
  }
  for (const b of done('Barracks')) produce(b, S.raiderTransition ? 'Archer' : 'Raider');
  if (S.raiderTransition) advanceTransitionArchers();
  if (workerCount >= 10 && workerCount < 12) for (const b of castles) produce(b, 'Worker');
  S.debug = {phase:S.raiderTransition ? 'two-Barracks Archers' : 'one-base Raiders', transition:S.raiderTransition, workers:workers.length, militia:Object.keys(militia).length, workerDefense, assetDefence:S.assetDefence, blocking, time:now};
  if (!own.some(u => u.getTypeName() === 'Raider') || S.raiderLoop) return;
  S.raiderLoop = true;
  function step() {
    const group = scope.getUnits({player:me, type:'Raider'}).sort(byId);
    if (!group.length) { S.raiderLoop = false; return; }
    const available=group.filter(u=>!S.guardTargets[id(u)]);
    if(available.length) runRaiderMicro(available);
    scope.setTimeout(step, 200);
  }
  step();
}

function raiderObjective(formation, start) {
  const sites = formation.castleSites || (formation.castleSites = {});
  for (const e of visible) {
    if (e.type === 'Castle') sites[e.id] = {x:e.x, y:e.y};
  }
  for (const key of Object.keys(sites)) {
    const p = sites[key];
    if (scope.canSeeField(p.x,p.y) && !visibleIDs[key]) {
      if (dist(p,start) <= 10) formation.mainCleared = true;
      delete sites[key];
    }
  }
  // A razed or abandoned start may be empty on our first visit.
  const reached = !formation.mainCleared && own.some(u =>
    u.getTypeName()==='Archer' && dist(pos(u),start)<6);
  if (reached && !Object.values(sites).some(p => dist(p,start)<=10) &&
      [[0,0],[-4,0],[4,0],[0,-4],[0,4]].every(([x,y])=>scope.canSeeField(start.x+x,start.y+y)))
    formation.mainCleared = true;
  if (!formation.mainCleared) return start;

  const from = formation.lastObjective || start;
  const nearest = list => list.sort((a,b) => dist(a,from)-dist(b,from) || a.x-b.x || a.y-b.y)[0];
  const castle = nearest(Object.values(sites));
  if (castle) return castle;
  const workers = visible.filter(e => e.type === 'Worker' && mines.some(m => dist(pos(m),e)<8));
  if (workers.length) return nearest(workers);
  const building = nearest(memory.filter(e => e.building));
  if (building) return building;

  // Search mines outside our base. Recheck the least recently visited sites after a sweep.
  const visited = formation.mineVisits || (formation.mineVisits = {});
  const candidates = mines.filter(m => dist(pos(m),home)>12 && dist(pos(m),start)>8);
  for (const m of candidates) if (scope.canSeeField(m.getX(),m.getY())) visited[id(m)] = now;
  const unseen = candidates.filter(m => !scope.canSeeField(m.getX(),m.getY()));
  const next = unseen.sort((a,b) => (visited[id(a)] || 0)-(visited[id(b)] || 0) ||
    dist(pos(a),from)-dist(pos(b),from) || id(a)-id(b))[0];
  return next ? pos(next) : start;
}

// Stage near home and release a compact group. A retreat remains in effect
// through loss of vision while reinforcements catch up.
function advanceTransitionArchers() {
  const formation = S.transitionFormation || (S.transitionFormation = {pushing:false});
  if (!enemyStarts.length && !formation.firstCastle) {
    const first = visible.find(e => e.type === 'Castle');
    if (first) formation.firstCastle = {x:first.x,y:first.y};
  }
  const start = enemyStarts[0] || formation.firstCastle;
  const front = start ? raiderObjective(formation,start) : visible[0] || formation.lastObjective || home;
  const distance = Math.max(1, dist(home, front));
  const rally = {x:home.x + 7*(front.x-home.x)/distance, y:home.y + 7*(front.y-home.y)/distance};
  formation.lastObjective = {x:front.x,y:front.y};
  const archers = army.filter(u => u.getTypeName() === 'Archer' && !assetGuards.has(id(u)));
  const spots = archers.map(pos);
  let center = rally, strength = 0;
  for (const point of spots) {
    const nearby = spots.filter(p => dist(p, point) <= 8).length;
    if (nearby > strength || (nearby === strength && dist(point, front) < dist(center, front))) {
      center = point;
      strength = nearby;
    }
  }
  const enemies = visible.filter(e => e.damage > 0 && e.type !== 'Worker');
  // Count a group at its point of contact, even when a scout sees it ahead of the Archers.
  let opposition = 0;
  for (const e of enemies) {
    if (dist(e, center) > 22 && dist(e, rally) > 18 && dist(e, front) > 18) continue;
    const count = enemies.filter(other => dist(e, other) <= 9).length;
    opposition = Math.max(opposition, count);
  }
  if (opposition && (opposition >= (formation.lastStrength || 0) || now >= formation.rememberUntil)) {
    formation.lastStrength = opposition;
    formation.rememberUntil = now + 90;
  }
  const expected = Math.max(opposition, now < formation.rememberUntil ? formation.lastStrength : 0);
  const raiderSupport = own.filter(u => u.getTypeName()==='Raider' &&
    u.getCurrentHP()>u.getEffectiveValue('hp')/2 && dist(pos(u),center)<=8).length;
  // A pair of healthy escorts can tip an even Archer fight. Never count distant reinforcements.
  const supportedStrength = strength + Math.floor(raiderSupport / 2);
  if (formation.pushing && (supportedStrength < expected || strength < 2)) formation.pushing = false;
  if (!formation.pushing && strength >= 4 && supportedStrength > expected) formation.pushing = true;
  const fallback = enemies.some(e => dist(e,rally) < 9) ? home : rally;
  formation.anchor = formation.pushing ? center : fallback;
  const homeThreat = enemies.find(e => dist(e, home) < 14);
  const fighters = enemyWrappers.filter(e => e.getTypeName() !== 'Worker' && e.getEffectiveValue('dmg') > 0);
  const opportunities = fighters.filter(e => dist(pos(e),center) <= 15);
  const contact = opportunities.slice().sort((a,b) => dist(pos(a),center) - dist(pos(b),center))[0];
  // Follow only Workers with combat orders. Mining Workers are never a retreat trigger.
  const pulled = enemyWrappers.filter(e => e.getTypeName()==='Worker' &&
    ['Attack','AMove'].includes(e.getCurrentOrderName()) && dist(pos(e),center)<=12);
  const previousScreen = formation.workerScreen;
  formation.workerScreen = null;
  if (formation.pushing && pulled.length >= (previousScreen ? 1 : 3) && dist(center,home)>16) {
    const nearest = pulled.slice().sort((a,b)=>dist(pos(a),center)-dist(pos(b),center))[0];
    const length = Math.max(1,dist(center,home));
    const back = previousScreen?.back || {x:center.x+5*(home.x-center.x)/length,y:center.y+5*(home.y-center.y)/length};
    formation.workerScreen = {back,worker:id(nearest)};
  }
  const siege = opportunities.filter(e=>e.getTypeName()==='Catapult' &&
    strength >= 5 && strength >= 2*opportunities.filter(g=>g.getTypeName()!=='Catapult' &&
      dist(pos(g),pos(e))<=8).length+2).sort((a,b)=>dist(pos(a),center)-dist(pos(b),center))[0];
  formation.exposedSiege = siege && !homeThreat ? id(siege) : null;
  if (siege && !homeThreat) {
    formation.pushing = true;
    formation.anchor = center;
  }
  const goal = homeThreat || (contact && pos(contact)) || front;
  // Prefer the target that the most bows can already reach. Within that group,
  // finish wounded units and allocate excess arrows to the next available enemy.
  const targets = opportunities.map(e => {
    const point = pos(e);
    return {unit:e, point, hp:e.getCurrentHP(), shooters:spots.filter(p => dist(p,point) <= 8).length};
  }).sort((a,b) => b.shooters-a.shooters || a.hp-b.hp || dist(a.point,center)-dist(b.point,center) ||
    id(a.unit)-id(b.unit));
  formation.focus = targets[0] && id(targets[0].unit);
  // Muster a local strike squad when bows can cover a melee approach. Keep its
  // membership and objective for one volley, including the Raider windup.
  const tick = Math.round(now*20);
  const wing = own.filter(u => u.getTypeName()==='Raider' && dist(pos(u),center)<=10);
  const bows = archers.filter(a => dist(pos(a),center)<=8);
  // While approaching, sort each rank across the direction of travel so
  // neighbours do not have to cross one another to reach their places.
  formation.raiderSlots = {};
  const bowSlots = {};
  const closestEnemy = opportunities.reduce((d,e)=>Math.min(d,dist(pos(e),center)),Infinity);
  const frontInContact = wing.some(u => fighters.some(e => dist(pos(u),pos(e))<4.5));
  const onApproach = closestEnemy>7.5 && (closestEnemy<20 || dist(center,front)<38);
  if (formation.pushing && wing.length && bows.length>=3 && !frontInContact && onApproach) {
    const origin = bows.reduce((q,a)=>({x:q.x+a.getX()/bows.length,y:q.y+a.getY()/bows.length}),{x:0,y:0});
    const heading = contact ? pos(contact) : goal, length = Math.max(1,dist(origin,heading));
    const dx=(heading.x-origin.x)/length, dy=(heading.y-origin.y)/length;
    const depth = u => (u.getX()-origin.x)*dx + (u.getY()-origin.y)*dy;
    const lateral = u => -u.getX()*dy + u.getY()*dx;
    const leading = wing.filter(u=>depth(u)>1.6).length >= Math.ceil(wing.length/2);
    const assignRank = (members,slots,forwardDistance,spacing) => {
      members.slice().sort((a,b)=>lateral(a)-lateral(b)||id(a)-id(b)).forEach((u,i)=>{
        const offset = Math.max(-5,Math.min(5,(i-(members.length-1)/2)*spacing));
        const ahead = forwardDistance + 0.15*Math.abs(offset);
        const q=reachableFrom(u,origin.x+dx*ahead-dy*offset,origin.y+dy*ahead+dx*offset);
        if (q) slots[id(u)]=q;
      });
    };
    if (!formation.deployedAt || now-formation.deployedAt>22) formation.deployedAt=now;
    const forming = now-formation.deployedAt<3 && !leading;
    assignRank(wing,formation.raiderSlots,forming ? 3.3 : 5.4,1.4);
    // Release the bows after three seconds even if terrain breaks the formation.
    if (forming) assignRank(bows,bowSlots,-1.5,1.4);
  } else if (!formation.pushing) {
    formation.deployedAt=0;
  }
  let squad = formation.strikeSquad;
  if (squad && (!formation.pushing || tick>squad.until || !targets.some(t=>id(t.unit)===squad.target))) {
    formation.strikeSquad = squad = null;
  }
  if (!squad && formation.pushing && bows.length>=3 && tick >= (formation.nextStrike || 0)) {
    for (const t of targets) {
      const members = wing.filter(u => u.getCurrentHP()>20 && dist(pos(u),t.point)<=8 &&
        u.getValue('tickOfLastWeaponFired')+u.getEffectiveValue('weaponCooldown')<=tick+20);
      const cover = bows.filter(a => dist(pos(a),t.point)<=a.getEffectiveValue('range')+3);
      if (!members.length || cover.length<3) continue;
      squad = {start:tick, until:tick+52, target:id(t.unit), raiders:members.map(id), archers:cover.map(id)};
      formation.strikeSquad = squad;
      formation.nextStrike = tick+55;
      break;
    }
  }
  for (let i=0; i<archers.length; i++) {
    const u = archers[i], p = spots[i];
    const localFoes = enemies.filter(e => dist(e,p) <= 12).length;
    const closeFriends = spots.filter(q => dist(q,p) <= 8).length;
    const unsupported = localFoes > closeFriends + (dist(p,center)<=5 ? Math.floor(raiderSupport/2) : 0);
    if (siege && !homeThreat && (!formation.workerScreen || dist(p,pos(siege))<=u.getEffectiveValue('range')+1) && dist(p,center)<=10) {
      if (u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==id(siege))
        order('Attack',[u],{unit:siege},1);
      continue;
    }
    if (formation.workerScreen && dist(p,center)<=9) {
      const chaser = pulled.slice().sort((a,b)=>dist(p,pos(a))-dist(p,pos(b)))[0];
      const gap = dist(p,pos(chaser));
      const ready = u.getValue('tickOfLastWeaponFired')+u.getEffectiveValue('weaponCooldown')<=tick;
      if (gap>3 && gap<=u.getEffectiveValue('range') && ready) {
        if (u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==id(chaser))
          order('Attack',[u],{unit:chaser},1);
      } else {
        // Preserve spacing while stepping back, especially inside Catapult range.
        const back=formation.workerScreen.back;
        const length = Math.max(1,dist(center,home));
        const dx=(home.x-center.x)/length, dy=(home.y-center.y)/length;
        const step=Math.min(4, (back.x-p.x)*dx+(back.y-p.y)*dy);
        if (gap<8 && step>0.8) move(u,{x:p.x+step*dx,y:p.y+step*dy},'Move');
        else if (gap<=u.getEffectiveValue('range') && u.getCurrentOrderName()!=='Attack') order('Attack',[u],{unit:chaser},1);
        else if (gap>u.getEffectiveValue('range') && u.getCurrentOrderName()!=='Hold Position') order('Hold Position',[u],null,1);
      }
      continue;
    }
    if (!formation.pushing || unsupported) {
      if (dist(p,fallback) > 4) move(u,fallback,'Move');
      else if (u.getCurrentOrderName() !== 'Hold Position') order('Hold Position',[u],null,2);
    } else if (bowSlots[id(u)]) {
      const slot=bowSlots[id(u)];
      if (dist(p,slot)>1.2) order('Move',[u],slot,1);
      else if (u.getCurrentOrderName()!=='Hold Position') order('Hold Position',[u],null,1);
    } else if (dist(p,center) > 8) {
      move(u,center,'Move');
    } else {
      const reach = u.getEffectiveValue('range') + 2;
      const shared = squad && squad.archers.includes(id(u)) && targets.find(t => id(t.unit)===squad.target &&
        t.hp>0 && dist(p,t.point)<=reach);
      const target = shared || targets.find(t => t.hp>0 && dist(p,t.point)<=reach);
      if (target) {
        if (u.getValue('targetUnit')?.id !== id(target.unit) || u.getCurrentOrderName() !== 'Attack')
          order('Attack',[u],{unit:target.unit},1);
        target.hp -= Math.max(1,u.getEffectiveValue('dmg')-target.unit.getEffectiveValue('armor'));
      } else if (contact || u.getCurrentOrderName() !== 'Attack') move(u,goal,'AMove');
    }
  }
}

function runRaiderMicro(group) {
  const tick = Math.round(scope.getCurrentGameTimeInSec() * 20);
  const seen = u => !u.isNeutral() && scope.canSeeField(u.getX(), u.getY());
  const enemies = scope.getUnits({enemyOf:me}).filter(u => seen(u) && !u.getFieldValue('isFlying'));
  const structures = scope.getBuildings({enemyOf:me}).filter(seen);
  const positions = group.map(pos);
  // Dress the approaching line across the path to contact. A Raider already in
  // striking distance keeps its windup, and distant reinforcements keep moving.
  const front = enemyStarts[0];
  const forwardLength = front && dist(front,home);
  const side = forwardLength ? {x:-(front.y-home.y)/forwardLength,
    y:(front.x-home.x)/forwardLength} : {x:0,y:1};
  // A healthy Raider may pass one ranged screen on its way to the main mine.
  // New runs can start in the first seven minutes and last at most 14 seconds.
  const raidDeadline = 7 * 60 * 20, passDuration = 14 * 20;
  const canPass = !S.raiderTransition && front && tick < raidDeadline + passDuration;
  if (!canPass) delete S.raiderPass;
  const passUntil = canPass && (S.raiderPass || (S.raiderPass = {}));
  const frontMine = canPass && mines.reduce((best, mine) =>
    !best || dist(pos(mine), front) < dist(pos(best), front) ? mine : best, null);
  const mineralLine = frontMine ? pos(frontMine) : front;
  const lateral = p => p.x*side.x+p.y*side.y;
  const nearest = (list, point, score) => {
    let best, bestScore = Infinity;
    for (const u of list) {
      const s = score(u, dist(pos(u), point));
      if (s < bestScore) { best = u; bestScore = s; }
    }
    return best;
  };
  const orders = S.raiderOrders || (S.raiderOrders = {});
  const observations = S.raiderPositions || {};
  S.raiderPositions = {};
  for (const e of enemies) S.raiderPositions[id(e)] = pos(e);
  const committed = new Map();
  const readyInTicks = u => u.getValue('tickOfLastWeaponFired') + u.getEffectiveValue('weaponCooldown') - tick;
  const readyFriends = group.filter(friend => readyInTicks(friend) <= 12);
  function damagePerHit(u,e) {
    const tags = u.getFieldValue('dmgModifierAttributes') || [];
    const bonus = u.getFieldValue('dmgModifierAddition') || [];
    let damage = u.getEffectiveValue('dmg');
    for (let i=0;i<tags.length;i++) if (e.getFieldValue(tags[i])) damage += bonus[i] || 0;
    return Math.max(1,damage-e.getEffectiveValue('armor'));
  }
  const threats = enemies.filter(e => e.getTypeName() !== 'Worker' || e.getCurrentOrderName() === 'Attack');
  // Compare the first second of two approaches. A ready enemy contributes its
  // damage if it can close on the Raider during that approach.
  function exposure(start, destination) {
    const distance = dist(start,destination);
    const fraction = distance ? Math.min(1, 3.2/distance) : 0;
    const end = {x:start.x+(destination.x-start.x)*fraction, y:start.y+(destination.y-start.y)*fraction};
    let damage = 0;
    for (const e of threats) {
      if (e.getValue('tickOfLastWeaponFired') + e.getEffectiveValue('weaponCooldown') > tick+20) continue;
      const reach = 1 + e.getEffectiveValue('range') + 20*e.getEffectiveValue('movementSpeed');
      if (dist(pos(e),end) <= reach) damage += e.getEffectiveValue('dmg');
    }
    return damage;
  }
  const coveringBows = S.transitionFormation?.pushing ? scope.getUnits({player:me,type:'Archer'}) : [];
  for (const u of group) {
    const p = pos(u);
    let target = nearest(enemies, p, (e,d) => d);
    let contact = target && dist(p,pos(target));
    const previous = orders[id(u)];
    function issue(name, dest, key) {
      if (previous && previous.key === key && tick - previous.tick < 30) return;
      combatOrder(name,[u],dest);
      orders[id(u)] = {key,tick};
    }
    const threat = nearest(threats, p, (e,d) => d);
    const t = threat && pos(threat), gap = t && dist(p,t);
    const readyIn = readyInTicks(u);
    const formation = S.transitionFormation;
    if (S.raiderTransition && formation?.anchor) {
      const anchor = formation.anchor;
      const lastHit = u.getLastAttack();
      const underFire = lastHit && tick - lastHit.time*20 < 40 ||
        threats.some(e => e.getValue('targetUnit')?.id === id(u) &&
          dist(p,pos(e)) <= e.getEffectiveValue('range')+2);
      const engine = threats.find(e=>id(e)===formation.exposedSiege);
      if (engine && dist(p,pos(engine))<=9 && coveringBows.filter(a=>dist(pos(a),pos(engine))<=10).length>=3 &&
          u.getCurrentHP()>20 && readyIn<=10) {
        issue('Attack',{unit:engine},'siege:'+id(engine));
        continue;
      }
      if (formation.workerScreen && dist(p,anchor)<=12) {
        const chaser = threats.find(e=>id(e)===formation.workerScreen.worker);
        if (chaser && readyIn<=0 && dist(p,pos(chaser))<2 && !underFire)
          issue('Attack',{unit:chaser},'retreat-hit:'+id(chaser));
        else {
          const back = formation.workerScreen.back;
          const dest = reachableFrom(u,back.x,back.y);
          if (dest) issue('Move',dest,'worker-pull:'+Math.round(dest.x)+','+Math.round(dest.y));
        }
        continue;
      }
      const slot = formation.raiderSlots?.[id(u)];
      if (slot && (!threat || gap>4.5) && !underFire) {
        if (dist(p,slot)>0.9) issue('Move',slot,'rank:'+Math.round(slot.x)+','+Math.round(slot.y));
        else issue('Hold Position',null,'front-rank');
        continue;
      }
      const squad = formation.strikeSquad;
      if (squad && formation.pushing && tick<=squad.until && squad.raiders.includes(id(u)) &&
          u.getValue('tickOfLastWeaponFired') < squad.start) {
        const mark = threats.find(e=>id(e)===squad.target);
        if (mark && dist(p,pos(mark))<=8 && dist(anchor,pos(mark))<=10) {
          const volley = threats.reduce((total,e) => e.getValue('targetUnit')?.id===id(u) &&
            dist(pos(e),p)<=e.getEffectiveValue('range')+2 ? total+e.getEffectiveValue('dmg') : total,0);
          if (u.getCurrentHP()>Math.max(12,volley*(dist(p,pos(mark))<3 ? 0.45 : 0.85))) {
            issue('Attack',{unit:mark},'escort-hit:'+id(mark));
            continue;
          }
        }
      }
      // The front rank may reach a target just before the named squad forms.
      // Take a ready, covered hit in its own lane instead of passing through the bows.
      const laneTarget = nearest(threats.filter(e=> e.getTypeName()!=='Worker' &&
        dist(p,pos(e))<5 && coveringBows.filter(a=>dist(pos(a),pos(e))<=8.5).length>=3),p,(e,d)=>d);
      if (laneTarget && readyIn<=8 && u.getCurrentHP()>25 &&
          (!underFire || dist(p,pos(laneTarget))<3.5)) {
        issue('Attack',{unit:laneTarget},'lane-hit:'+id(laneTarget));
        continue;
      }
      const supported = formation.pushing && dist(p,anchor) <= 9;
      const reachableTargets = supported && !underFire && readyIn <= 4
        ? threats.filter(e => dist(p,pos(e)) <= 7 && dist(anchor,pos(e)) <= 9) : [];
      const strike = reachableTargets.find(e => id(e) === formation.focus) ||
        nearest(reachableTargets,p,(e,d) => d);
      if (strike) {
        issue('Attack',{unit:strike},'escort-hit:'+id(strike));
      } else {
        let back = anchor;
        if (formation.pushing && underFire && threat) {
          const t = pos(threat), length = Math.max(1,dist(t,anchor));
          back = {x:anchor.x+3*(anchor.x-t.x)/length, y:anchor.y+3*(anchor.y-t.y)/length};
        }
        const dest = reachableFrom(u,back.x,back.y);
        if (dest && dist(p,back)>1.5)
          issue('Move',dest,'escort:'+Math.round(dest.x)+','+Math.round(dest.y));
        else issue('Hold Position',null,'escort-hold');
      }
      continue;
    }
    if (canPass) {
      const raiderID = id(u), hp = u.getCurrentHP();
      const distanceToMain = dist(p, front);
      if (!passUntil[raiderID] && tick < raidDeadline && hp > 90 && dist(p, home) > 18 &&
          distanceToMain > 15 && distanceToMain < 45 &&
          threats.some(e => e.getEffectiveValue('range') >= 3 && dist(pos(e), p) < 11)) {
        passUntil[raiderID] = tick + passDuration;
      }
      if (passUntil[raiderID] > tick && hp > 65 && dist(p, mineralLine) > 7) {
        const dest = reachableFrom(u, mineralLine.x, mineralLine.y);
        if (dest) {
          issue('Move', dest, 'pass-screen');
          continue;
        }
      }
    }
    const old = threat && observations[id(threat)];
    const fleeing = old && (t.x-old.x)*(t.x-p.x)+(t.y-old.y)*(t.y-p.y) > 0.12;
    if (threat && gap < 6 && !fleeing && readyIn > Math.max(7, gap*4)) {
      // Adjacent Raiders take slightly different escape lanes before turning back.
      let dx = (p.x-t.x)/Math.max(0.1,gap), dy = (p.y-t.y)/Math.max(0.1,gap);
      for (const q of positions) {
        const d = dist(q,p);
        if (d > 0 && d < 1.8) { dx += 0.45*(p.x-q.x)/d; dy += 0.45*(p.y-q.y)/d; }
      }
      const angle = Math.atan2(dy,dx);
      let escape, bestClearance = -Infinity;
      const nearby = threats.filter(e => dist(p,pos(e)) < 7);
      for (const offset of [0,0.65,-0.65,1.25,-1.25]) {
        const dest = {x:p.x+3.3*directionCos(angle+offset),y:p.y+3.3*directionSin(angle+offset)};
        if (!scope.positionIsPathable(Math.ceil(dest.x),Math.ceil(dest.y)) ||
            !scope.isReachable(Math.ceil(p.x),Math.ceil(p.y),Math.ceil(dest.x),Math.ceil(dest.y))) continue;
        const clearance = movementScore(Math.min(...nearby.map(e=>dist(dest,pos(e))-e.getEffectiveValue('range'))));
        if (clearance > bestClearance+0.3) { bestClearance=clearance; escape=dest; }
      }
      if (escape) {
        const dest=escape;
        const flash = gap < 2 && u.getCurrentHP() < 95 && u.getMana() >= 25 && scope.canSeeField(dest.x,dest.y);
        issue(flash?'Flash':'Move', dest, 'away:'+Math.round(dest.x)+','+Math.round(dest.y));
      }
    } else if (target && contact < 13) {
      // Retreat has already taken priority. Never lengthen a melee windup or
      // expose the attacker to more damage to finish a wounded target.
      const baseRisk = exposure(p,pos(target));
      let focus = null, bestRisk = baseRisk, bestScore = Infinity;

      if (contact > 1.2 && readyIn <= 12) {
        for (const e of enemies) {
          const q = pos(e), distance = dist(p,q);
          if (distance > 5) continue;
          const risk = exposure(p,q);
          if (risk > baseRisk || (risk > 0 && distance > contact+0.8)) continue;
          const remaining = e.getCurrentHP()-(committed.get(id(e)) || 0);
          const hit = damagePerHit(u,e);
          const helpers = readyFriends.filter(friend => dist(pos(friend),q)<=distance+0.8 && dist(pos(friend),q)<5);
          if (remaining <= 0 || remaining > hit*helpers.length) continue;
          const score = remaining/hit + distance*0.3;
          if (risk < bestRisk || (risk === bestRisk && score < bestScore)) {
            bestRisk=risk; bestScore=score; focus=e;
          }
        }
      }
      if (focus) { target=focus; contact=dist(p,pos(target)); }
      const neighbours = !focus && contact > 4 && contact < 10
        ? positions.filter(q => dist(q,p) < 4).sort((a,b) => lateral(a)-lateral(b)) : [];
      const rank = neighbours.findIndex(q => q.x === p.x && q.y === p.y);
      const offset = Math.max(-2.5, Math.min(2.5, (rank-(neighbours.length-1)/2)*1.15));
      const dest = {x:target.getX()+side.x*offset,y:target.getY()+side.y*offset};
      if (neighbours.length >= 3 && Math.abs(offset)>0.6 && exposure(p,dest)<=baseRisk && scope.positionIsPathable(Math.ceil(dest.x),Math.ceil(dest.y))) {
        issue('Move',dest,'flank:'+Math.round(dest.x)+','+Math.round(dest.y));
      } else {
        issue('Attack',{unit:target},'attack:'+id(target));
        if (readyIn <= 12 && contact < 5) {
          const hit = damagePerHit(u,target);
          committed.set(id(target),(committed.get(id(target)) || 0)+hit);
        }
      }
    } else {
      const building = nearest(structures,p,(b,d) => d);
      if (building) issue('Attack',{unit:building},'attack:'+id(building));
      else {
        const objective = target ? pos(target) : enemyStarts[0];
        if (objective) issue('AMove',objective,'advance:'+Math.round(objective.x)+','+Math.round(objective.y));
      }
    }
  }
  const living = new Set(group.map(u=>String(id(u))));
  for (const key of Object.keys(orders)) if (!living.has(key)) delete orders[key];
}

function towerThreats(memory,start,dist){
  return memory.filter(e=>e.type==='Watchtower'&&dist(e,start)<36)
    .sort((a,b)=>dist(a,start)-dist(b,start)||a.id-b.id);
}

// Buildings occupy blocked tiles. Compare walkable exits and approaches
// instead of querying reachability between the two blocked centres.
function buildingAccessAreas(b,toward){
  const areas=new Map(),p=b.getBuildPosition(),size=b.getFieldValue('size');
  // Catapults use the two-by-two grid. An integer waypoint lies between
  // four tiles. A one-tile exit can return a zero-length path.
  perimeter(p.x-1,p.y-1,(b.getFieldValue('sizeX')||size)+1,(b.getFieldValue('sizeY')||size)+1,(x,y)=>{
    if(x<1||y<1||x>=scope.getMapWidth()||y>=scope.getMapHeight())return;
    if(!scope.positionIsPathable(x,y)||!scope.positionIsPathable(x+1,y)||
       !scope.positionIsPathable(x,y+1)||!scope.positionIsPathable(x+1,y+1))return;
    const area=scope.getAreaCode(x,y);
    if(area<0)return;
    const gap=dist({x,y},toward);
    if(!areas.has(area)||gap<areas.get(area).gap)areas.set(area,{x,y,gap});
  });
  return areas;
}

function usableSiegeWorkshops(castle,sites){
  const shops=done('Workshop');
  if(!castle||!shops.length)return [];
  return shops.filter(shop=>{
    if(sites.some(t=>now-t.seen<=14&&t.completed&&
       dist(t,pos(shop))<=t.range+t.radius+shop.getEffectiveValue('radius')))return false;
    const approaches=buildingAccessAreas(castle,pos(shop));
    for(const [area,exit] of buildingAccessAreas(shop,home)){
      const target=approaches.get(area);
      if(!target)continue;
      // A Worker can fit through a one-tile gap. Check the larger grid too.
      // Nearby exits on the same land can already defend the Castle.
      if(exit.gap<=8)return true;
      const walk=scope.getGroundDistanceForType(exit.x,exit.y,target.x,target.y,'catapult');
      if(walk>0&&walk>=dist(exit,target)-3)return true;
    }
    return false;
  });
}

// A pair can cover one local foundation. Reinforcements across the map
// or Archers already withdrawing cannot substitute for a tower crew.
function archerCover(natural,site){
  if(!natural||!site)return false;
  let ready=0;
  for(const a of army){
    if(a.getTypeName()!=='Archer'||a.getCurrentHP()<0.6*a.getEffectiveValue('hp')||
       id(a)===S.returningScout||id(a)===S.armyIntel?.id||S.kitingToCover?.[id(a)]||
       dist(pos(a),natural)>12||dist(pos(a),site)>12)continue;
    const walk=scope.getGroundDistance(a.getX(),a.getY(),site.x,site.y);
    if(walk>=0&&walk<=15&&++ready===2)return true;
  }
  return false;
}

// An early tower line can already cover its next foundation when we first
// see it. Keep miners working and outrange it from a protected Workshop.
function planTowerRush(){
  if(!S.towerRush&&now>=180&&!enemyBuildings.some(b=>b.getTypeId()==='watchtower'&&initialCastle&&towerCanHit(b,initialCastle)))return false;
  const sites=towerThreats(memory,start,dist);
  if(!S.towerRush){
    if(!sites.some(e=>visibleIDs[e.id])||!initialCastle||id(initialCastle)!==S.startingCastleId||
       (now<180&&done('Castle').length!==1))return false;
    if(done('Castle').length===1)releaseOpeningForSiege(sites);
    scope.traceVenibot?.('tower','respond',sites.length);
    S.towerRush={since:now,sent:{}};
  }
  // A faction switch starts OG without its usual first-tick expansion plan.
  const state=S.towerRush;
  const survey=scope.venibotSelection?.towerSite;
  if(!state.site && survey && !excludedMines.has(survey.mine))state.site=survey;
  if(!state.site && !S.naturalOpening && (!state.nextPlan || now>=state.nextPlan)){
    S.naturalOpening=planNaturalOpening();
    state.nextPlan=now+10;
  }
  const site=state.site || S.naturalOpening;
  const expansion=mines.find(m=>id(m)===site?.mine);
  const pad=state.pad||site?.castle;
  // Finishing the natural must not divert the first Catapult's gold.
  const natural=typed('Castle').find(b=>id(b)!==S.startingCastleId);
  const finished=natural&&!natural.isUnderConstruction();
  const shops=usableSiegeWorkshops(initialCastle,sites);
  const siegeReady=army.some(u=>u.getTypeName()==='Catapult')||
    shops.some(b=>b.getUnitTypeNameInProductionQueAt(1)==='Catapult');
  // Match the crew's fog search window. Old map memory alone should not
  // keep a productive second Castle in emergency mode for minutes.
  const recentTower=sites.some(e=>now-e.seen<=14);
  if(!initialCastle||id(initialCastle)!==S.startingCastleId||now-state.since>480||
     (finished&&!recentTower&&(!state.keptNatural||siegeReady))||
     (!finished&&(!pad||!expansion)&&!sites.length)||
     visible.some(e=>!e.building&&e.type!=='Worker'&&e.damage>0&&dist(e,home)<14)){
    scope.traceVenibot?.('tower','release',sites.length);
    delete S.towerRush;
    return false;
  }
  const mine=mines.slice().sort((a,b)=>dist(pos(a),home)-dist(pos(b),home)||byId(a,b))[0];
  if(!mine){delete S.towerRush;return null;}
  const point=natural?pos(natural):pad;
  const foundation=natural&&!finished&&P.snapshot(natural,now);
  const gun=foundation&&enemyBuildings.find(b=>b.getTypeName()==='Watchtower'&&
    !b.isUnderConstruction()&&P.edge(P.snapshot(b,now),foundation)<=b.getEffectiveValue('range'));
  const threat=gun?pos(gun):sites[0];
  const covered=archerCover(point,threat);
  if(state.since===now&&!finished){
    const halfway=natural&&natural.getValue('buildTicksLeft')*2<=scope.getTypeFieldValue('castle','buildTime');
    const walking=workers.some(w=>w.getCurrentOrderName()==='Build Castle');
    state.keptNatural=!!((natural||walking)&&(covered||(halfway&&!gun)));
    redirectOpeningBuilders(mine,state,natural);
  }else if(state.keptNatural&&gun&&!covered){
    state.keptNatural=false;
    redirectOpeningBuilders(mine,state,natural);
  }
  return {state,sites,mine,expansion,pad,shops,archerSite:covered&&!gun?threat.id:null};
}

function planWolfScreen(){
  // Only the production detector can unlock a larger Worker screen.
  const naturalSiteForGuard=naturalFoundation || naturalAnchor;
  const wallCover=openingPlan?.wall?.cover;
  const wolfOpening=!postOpening && bases.length<=2;
  const earlyWall=wolfOpening && naturalSiteForGuard && !S.is2Den && wallCover?.length && screenBows.length;
  const wallThreats=wolfOpening ? visible.filter(e=>e.damage>0 && (ownSnapshots[e.targetId] ||
    bases.some(b=>dist(e,b)<C.threatRadius))) : [];
  const nearbyPack=wallThreats.filter(e=>e.type==='Wolf');
  const wallWolves=nearbyPack.filter(e=>naturalSiteForGuard && dist(e,naturalSiteForGuard)<C.threatRadius);
  // Remember each sighting across short trips into fog. A visible Wolf that
  // leaves the area no longer contributes to the natural's guard request.
  const wolfSightings=S.guardWolfSightings??={};
  for(const e of nearbyPack)wolfSightings[e.id]=now;
  for(const key of Object.keys(wolfSightings)){
    if(!wolfOpening || now-wolfSightings[key]>12 || (visibleIDs[key] && !nearbyPack.some(e=>e.id===Number(key))))delete wolfSightings[key];
  }
  const oneWolfGuard=Object.keys(wolfSightings).length>=2;
  const lightWolfWall=earlyWall && wallThreats.length===wallWolves.length &&
    (wallWolves.length>0 || now-(S.wallWolfSeen??-Infinity)<(oneWolfGuard?12:8));
  // All Wolf-defense routines recruit from the same roster, including on maps
  // where the opening planner could not find a wall.
  const groupWallDefense=wolfOpening && S.is2Den && !!openingPlan?.wall?.pocket;
  const wolfGuardLimit=groupWallDefense ? 0 : S.is2Den ? 4 : Number(oneWolfGuard);
  return {naturalSiteForGuard,wallCover,wolfOpening,nearbyPack,wallWolves,oneWolfGuard,lightWolfWall,groupWallDefense,wolfGuardLimit};
}

// The opening controls spending and objectives, never combat orders.
function runTowerEconomy(plan,free){
  const {state,sites,mine,expansion,pad,shops}=plan;
  const production=buildings.filter(b=>dist(pos(b),home)<14);
  const count=type=>production.filter(b=>b.getTypeName()===type).length;

  // Keep the mining lane clear and prefer the far side of the Castle.
  // Use visible, reachable ground even when the opening wall is still planned.
  function build(type,compact=false){
    // An occupied footprint can leave a paid Build order waiting forever.
    // Once a foundation exists the builder switches to Repair.
    const pending=state.builds?.[type];
    const waiting=workers.find(w=>w.getCurrentOrderName()==='Build '+type);
    if(waiting){
      if(pending&&id(waiting)===pending.worker&&now-pending.time>14){
        scope.order('Mine',[waiting],{unit:mine});
        (state.blocked||(state.blocked=new Set())).add(pending.key);
      }
      return;
    }
    if(budget<cost(type))return;
    const size=scope.getTypeFieldValue(type.toLowerCase(),'size');
    const gold=pos(mine), lane=dist(home,gold);
    let site,builder,best=Infinity;
    for(let dx=-9;dx<=9;dx++)for(let dy=-9;dy<=9;dy++){
      const x=Math.round(home.x)+dx,y=Math.round(home.y)+dy;
      const q={x:x+(size-1)/2,y:y+(size-1)/2};
      const baseDist=dist(q,home), mineDist=dist(q,gold);
      if(baseDist<(compact?2:5)||mineDist<(compact?3:5)||baseDist+mineDist<lane+(compact?1:4))continue;
      if(state.blocked?.has(x+','+y)||sites.some(e=>dist(e,q)<(compact?8.8:11))||!scope.canSeeField(x,y)||!scope.canBuildAt(x,y,type.toLowerCase()))continue;
      for(const w of free){
        const value=baseDist+0.4*dist(pos(w),q)-0.45*dist(q,sites[0]||start);
        if(value>=best||!scope.isReachable(Math.ceil(w.getX()),Math.ceil(w.getY()),x,y))continue;
        best=value;site={x,y};builder=w;
      }
    }
    if(builder){
      scope.order('Build '+type,[builder],site);
      (state.builds||(state.builds={}))[type]={worker:id(builder),time:now,key:site.x+','+site.y};
      free.splice(free.indexOf(builder),1);
      budget-=cost(type);
    }else if(type==='Workshop'&&!compact&&free.length){
      // A penned-in main may have no room with normal production clearance.
      // Retry once using the countertower buffer, still outside tower range.
      build(type,true);
    }
  }
  const cats=army.filter(u=>u.getTypeName()==='Catapult');
  const bows=army.length-cats.length;
  // Reuse production in the main unless a tower can actually hit it.
  const barracks=production.filter(b=>b.getTypeName()==='Barracks'&&sites.every(e=>dist(e,pos(b))>=9.5));
  // Buy a second Catapult before diverting gold if the line is already
  // reaching the main. Otherwise overlap Barracks construction with the first.
  const siegeCount=cats.length+shops.filter(b=>b.getUnitTypeNameInProductionQueAt(1)==='Catapult').length;
  const savingForCat=!siegeCount;
  const space=capacity-supply;
  const pendingShop=production.some(b=>b.getTypeName()==='Workshop'&&b.isUnderConstruction());
  // While a Workshop finishes, keep enough gold for the first Catapult.
  // Surplus can fund Workers and housing without delaying that order.
  const reserve=savingForCat&&(shops.length||pendingShop)&&space>=3?cost('Catapult'):0;
  const siegeGoal=sites.some(e=>dist(e,home)<17)?2:1;
  // A Workshop at the natural can already train the first Catapult.
  // Only prerequisites and a real supply block outrank that purchase.
  if(!shops.length&&!pendingShop){
    if(!typed('House').length)build('House');
    else if(done('House').length)build('Workshop');
  }else if(space<3&&!typed('House').some(b=>b.isUnderConstruction()))build('House');
  else if(!savingForCat||budget>=reserve+cost('House')){
    if(!count('House')||(space<=5&&!typed('House').some(b=>b.isUnderConstruction())))build('House');
    else if(siegeCount>=siegeGoal&&!barracks.length)build('Barracks');
  }

  // Reuse the opening's mine and Castle pad. Send the builder only after
  // Archers can escort it and no recent threat covers the route endpoints.
  const natural=typed('Castle').find(b=>id(b)!==S.startingCastleId);
  const secure=expansion&&pad&&cats.length>=2&&bows>=2&&
    !memory.some(e=>now-e.seen<12&&(e.type==='Watchtower'||(!e.building&&e.type!=='Worker'))&&
      (dist(e,pad)<14||dist(e,pos(expansion))<12||dist(e,home)<15));
  const nearestBuilder=()=>free.filter(onWalkableField)
    .sort((a,b)=>dist(pos(a),pad)-dist(pos(b),pad)||byId(a,b))[0];
  const builder=byID[state.builder];
  if(natural&&natural.isUnderConstruction()&&now>state.since){
    S.naturalId=id(natural);
    // A tower can kill the builder before it finishes the Castle. Track
    // progress and avoid sending a stream of replacements into tower fire.
    const left=natural.getValue('buildTicksLeft');
    if(left!==state.left){
      state.left=left;
      state.progress=now;
    }else if(secure&&now-state.progress>=4&&
        !workers.some(w=>w.getCurrentOrderName()==='Repair'&&w.getValue('targetUnit')?.id===id(natural))){
      const replacement=nearestBuilder();
      if(replacement){
        scope.order('Repair',[replacement],{unit:natural});
        free.splice(free.indexOf(replacement),1);
        state.progress=now;
      }
    }
  }
  const enRoute=builder?.getCurrentOrderName()==='Build Castle';
  // Unit traffic or a fresh building can block a reserved Castle pad.
  // Release the old builder and choose another connected spot at that mine.
  if(!natural&&enRoute&&now-state.ordered>28){
    scope.order('Mine',[builder],{unit:mine});
    const skip=state.skip||(state.skip=new Set());
    skip.add(pad.x+','+pad.y);
    state.pad=openingCastleSpot(expansion,builder,skip);
    delete state.builder;
  }
  if(!enRoute&&!natural&&secure&&budget>=cost('Castle')){
    const w=nearestBuilder();
    // The old wall may already occupy the site before a builder is sent.
    if(w && !scope.canBuildAt(pad.x,pad.y,'castle')){
      if(!state.nextPad || now>=state.nextPad){
        state.pad=openingCastleSpot(expansion,w);
        state.nextPad=now+5;
      }
    }else if(w){
      scope.order('Build Castle',[w],{x:pad.x,y:pad.y});
      state.builder=id(w);
      state.ordered=now;
      free.splice(free.indexOf(w),1);
    }
  }
  if(!natural&&secure&&!enRoute)budget-=cost('Castle');
  for(const w of free)if(w.getCurrentOrderName()!=='Mine')scope.order('Mine',[w],{unit:mine});
  function trainUnit(b,type,command){
    if(!b.getUnitTypeNameInProductionQueAt(1)&&budget>=cost(type)){
      scope.order(command,[b]);budget-=cost(type);return true;
    }
  }
  let queued=siegeCount;
  for(const b of shops){
    if(queued>=4||space<3*(queued-siegeCount+1))break;
    if(trainUnit(b,'Catapult','Construct Catapult'))queued++;
  }
  if(cats.length&&capacity-supply>=2)for(const b of barracks)if(!b.isUnderConstruction())trainUnit(b,'Archer','Train Archer');
  if(workers.length<11&&(shops.length||pendingShop)&&space>(savingForCat?3:0)&&budget>=reserve+cost('Worker'))trainUnit(initialCastle,'Worker','Train Worker');


  S.debug={time:now,phase:'Tower rush defence',towers:sites.length};
  return {target:secure?pad:sites[0]||pad||mapIntel.targets[0],escort:secure&&expansion};
}

function releaseOpeningForSiege(sites){
  // Only abandon paid natural production when a newly seen tower covers it.
  for(const b of typed('Barracks')){
    if(b.isUnderConstruction()&&dist(pos(b),home)>13&&sites.some(e=>dist(e,pos(b))<10)){
      scope.order('Cancel',[b]);
      delete S.pending.Barracks;
    }
  }
  if(scope.venibotSelection?.towerFrom){
    // Release incompatible foundations. A main Workshop can produce siege immediately.
    for(const b of buildings){
      if(!b.isUnderConstruction()){
        // Recover gold from the old opening before buying siege and cover.
        if(['Wolf','Gatling Gun'].includes(b.getUnitTypeNameInProductionQueAt(1)))scope.order('Cancel',[b]);
        continue;
      }
      const type=b.getTypeName();
      if(type==='Wolves Den'||b.getTypeId()==='snakecharmer'||type==='Advanced Workshop'||
         (type==='Workshop'&&dist(pos(b),home)>=14))scope.order('Cancel',[b]);
    }
  }
}

function redirectOpeningBuilders(mine,state,natural){
  // Preserve the surveyed pad even if the opening investment is abandoned.
  if(natural&&!state.keptNatural)scope.order('Cancel',[natural]);
  delete S.pending.Castle;
  delete S.expansionMission;
  for(const w of workers){
    const order=w.getCurrentOrderName();
    // A walking builder still has the paid Build order. Once placed, the
    // foundation is the Repair target of every Worker assisting construction.
    if(!state.keptNatural&&(order==='Build Castle'||
       (natural&&order==='Repair'&&w.getValue('targetUnit')?.id===id(natural)))){
      scope.order('Mine',[w],{unit:mine});
      usedWorkers[id(w)]=true;
    }else if(state.since===now&&scope.venibotSelection?.towerFrom){
      if(order==='Build Wolves Den'||order===scope.getCommandFromCommandName('buildsnakecharmer')?.name||order==='Build Advanced Workshop'||
         (order==='Build Workshop'&&dist(pos(w),home)>=14))scope.order('Mine',[w],{unit:mine});
    }
  }
}

function releaseFactionBuilders(mainLine){
  // A dropped faction plan may already have sent a builder. Use native order
  // names here, before the old Workshop or Den can occupy the expansion.
  if(mainLine && scope.venibotSelection?.workerFrom && !S.workerHandoff){
    S.workerHandoff=true;
    for(const w of workers){
      if(['Build Workshop','Build Wolves Den',scope.getCommandFromCommandName('buildsnakecharmer')?.name,'Build Advanced Workshop'].includes(w.getCurrentOrderName())){
        scope.order('Mine',[w],{unit:mainLine.mine});
        usedWorkers[id(w)]=true;
      }
    }
    for(const b of buildings){
      if(b.isUnderConstruction() && (b.getTypeId()==='snakecharmer'||['Wolves Den','Advanced Workshop','Workshop'].includes(b.getTypeName())) &&
         dist(pos(b),home)>13)scope.order('Cancel',[b]);
    }
  }
}

// Assign each visible foundation its own crew. Keep the crew together until
// the site disappears or finishes. An enemy Worker leaving the site should
// never lead the miners away from an unfinished tower.
function interruptTowers(available,sites,archerSite){
  const crews=S.towerCrews||(S.towerCrews={});
  const active=enemyBuildings.filter(b=>b.getTypeName()==='Watchtower'&&b.isUnderConstruction()&&
    sites.some(e=>e.id===id(b)));
  // getLastAttack gives the victim position and incoming bearing. Learn a
  // firing arc only after a pulled Worker actually takes a hit. Carry that
  // observation across cancellations so a new pad cannot lure a fresh crew.
  const firing=S.towerFire||(S.towerFire={});
  for(const key of Object.keys(firing))if(!memory.some(e=>e.id===Number(key)))delete firing[key];
  for(const [key,crew] of Object.entries(crews)){
    for(const wid of crew.ids){
      const hit=byID[wid]?.getLastAttack();
      if(!hit||hit.time<=crew.since||now-hit.time>1.5)continue;
      const gun=sites.find(e=>{
        if(active.some(b=>id(b)===e.id))return false;
        const dx=e.x-hit.x,dy=e.y-hit.y,dir=hit.direction;
        return dist(e,hit)<=e.range+e.radius+1&&
          dx*dir.x+dy*dir.y>0.90*dist(e,hit)*Math.hypot(dir.x,dir.y);
      });
      if(gun)firing[gun.id]=true;
    }
    // A fleeting sighting is enough to dispatch a crew. Memory drops the
    // site when the tile is seen empty. Never target a hidden unit by ID.
    if(!sites.some(e=>e.id===Number(key)&&now-e.seen<=14) ||
       enemyBuildings.some(b=>id(b)===Number(key)&&!b.isUnderConstruction()))delete crews[key];
  }
  const taken=new Set();
  const foundations=new Map(active.map(b=>[id(b),b]));
  const pending=sites.filter(e=>crews[e.id]||foundations.has(e.id))
    .sort((a,b)=>dist(a,home)-dist(b,home)||a.id-b.id);
  for(const site of pending){
    const key=site.id,tower=foundations.get(key);
    if(key===archerSite||sites.some(e=>firing[e.id]&&dist(e,site)<e.range+e.radius+2)){
      delete crews[key];
      continue;
    }
    const crew=crews[key]||(crews[key]={ids:[],since:now});
    const pool=available.filter(w=>!taken.has(id(w)));
    pool.sort((a,b)=>Number(crew.ids.includes(id(b)))-Number(crew.ids.includes(id(a)))||
      dist(pos(a),site)-dist(pos(b),site)||byId(a,b));
    crew.ids=pool.slice(0,3).map(id);
    for(const wid of crew.ids){
      const w=byID[wid];
      taken.add(wid);
      if(!tower){
        if(w.getCurrentOrderName()!=='Move'||now-site.seen<=1.1)
          scope.order('Move',[w],{x:site.x,y:site.y});
      }else if(w.getCurrentOrderName()!=='Attack'||w.getValue('targetUnit')?.id!==key)
        scope.order('Attack',[w],{unit:tower});
    }
  }
  return taken;
}

// Reserve militia before construction, mining or squad assignment in either
// opening. A completed second Castle must not cancel an ongoing rescue.
function defendHome(plan){
  const claimed=new Set(),handled=new Set(),militia={};
  const sites=plan?plan.sites:memory.filter(e=>e.type==='Watchtower'&&buildings.some(b=>dist(e,pos(b))<16));
  const cats=army.filter(u=>u.getTypeName()==='Catapult');
  const escortNeeded=cats.length&&enemyWrappers.some(e=>e.getTypeName()==='Worker');
  // Pursuit continues alongside the three additional Workers per pad.
  for(const [key,task] of Object.entries(S.pursuit||{})){
    militia[task.worker]=true;
    if(task.seen===now)handled.add(Number(key));
  }
  if(!plan&&!sites.length&&!S.towerCrews&&!escortNeeded)return {claimed,handled,militia};
  const repairing=new Set(Object.values(S.repairs).map(r=>r.worker));
  const available=workers.filter(w=>!usedWorkers[id(w)]&&!/^Build |Repair/.test(w.getCurrentOrderName())&&
    (plan||id(w)!==S.scoutId&&!repairing.has(id(w))));
  const pulled=sites.length||S.towerCrews?interruptTowers(available,sites,plan?.archerSite):new Set();
  for(const wid of pulled)militia[wid]=usedWorkers[wid]=true;
  const free=available.filter(w=>!pulled.has(id(w)));
  if(plan){
    // Drive builders off a covered foundation instead of trading tower fire.
    for(const guard of done('Watchtower')){
      const worker=enemyWrappers.find(u=>u.getTypeName()==='Worker'&&dist(pos(u),pos(guard))<8);
      if(worker&&guard.getValue('targetUnit')?.id!==id(worker))scope.order('Attack',[guard],{unit:worker});
    }
  }
  if(!escortNeeded)return {claimed,handled,militia,free};
  // Builders can slip inside minimum range while siege is busy clearing towers.
  // Keep a short pursuit leash so miners don't follow a feint back into fire.
  // A nearby builder alone must not interrupt bombardment. Remember attacks
  // briefly so a sidestep between swings does not dismiss the escort.
  const threats=S.siegeThreats||(S.siegeThreats={});
  for(const key of Object.keys(threats))if(now-threats[key]>=4)delete threats[key];
  const intruders=enemyWrappers.filter(e=>{
    if(e.getTypeName()!=='Worker'||dist(pos(e),home)>=19)return false;
    const victim=e.getValue('targetUnit')?.id;
    if(cats.some(c=>id(c)===victim&&dist(pos(c),pos(e))<5))threats[id(e)]=now;
    return now-threats[id(e)]<4&&cats.some(c=>dist(pos(c),pos(e))<6);
  });
  const escorts=S.siegeEscorts||(S.siegeEscorts={});
  for(const wid of Object.keys(escorts))if(!byID[wid]||!threats[escorts[wid]])delete escorts[wid];
  const safe=q=>!sites.some(e=>dist(e,q)<9);
  let spare=Math.min(4,free.length-5);
  for(const e of intruders){
    if(spare<=0||!safe(pos(e)))continue;
    const pool=free.filter(w=>onWalkableField(w)&&dist(pos(w),pos(e))<17&&w.getCurrentHP()>40);
    pool.sort((a,b)=>Number(escorts[id(b)]===id(e))-Number(escorts[id(a)]===id(e))||
      dist(pos(a),pos(e))-dist(pos(b),pos(e))||byId(a,b));
    // A follower already attacking this diver counts toward the escort pair.
    const needed=S.pursuit?.[id(e)]?.seen===now?1:2;
    for(const w of pool.slice(0,Math.min(needed,spare))){
      handled.add(id(e));
      escorts[id(w)]=id(e);
      free.splice(free.indexOf(w),1);
      militia[id(w)]=usedWorkers[id(w)]=true;
      spare--;
      if(w.getCurrentOrderName()!=='Attack'||w.getValue('targetUnit')?.id!==id(e))
        scope.order('Attack',[w],{unit:e});
    }
  }

  if(intruders.length){
    const mine=plan?.mine||mines.slice().sort((a,b)=>dist(pos(a),home)-dist(pos(b),home)||byId(a,b))[0];
    const contact=visible.filter(a=>intruders.some(e=>id(e)===a.id));
    for(const u of army){
      const a=ownSnapshots[id(u)];
      const close=contact.reduce((l,r)=>dist(a,l)<=dist(a,r)?l:r);
      const step=defensiveStep(a,close,contact,[],false,false);
      if(step){
        const cover=a.minRange&&mine&&reachableFrom(u,Math.round(mine.getX()),Math.round(mine.getY()));
        const dest=cover&&safe(cover)?cover:reachableFrom(u,step.x,step.y);
        if(dest&&safe(dest)){
          if(u.getCurrentOrderName()!=='Move')scope.order('Move',[u],dest);
          claimed.add(a.id);
          continue;
        }
      }
      const target=P.target(a,contact.filter(e=>P.edge(a,e)<=a.range),observations);
      if(target){
        if(a.targetId!==target.id)scope.order('Attack',[u],{unit:intruders.find(e=>id(e)===target.id)});
        claimed.add(a.id);
      }
    }
  }
  return {claimed,handled,militia,free};
}

// Mobile contact gets the same skirmish controller as ordinary squads.
// Only unclaimed units receive the longer-lived siege or escort objective.
function executeDefenseObjective({target,escort},sent,reserved){
  const units=army.filter(u=>!reserved.has(id(u)));
  const engaged=typeof runLocalEngagements==='function'?runLocalEngagements(units):new Set();
  const tower=target&&enemyBuildings.find(b=>id(b)===target.id);
  for(const u of army){
    const key=id(u);
    if(reserved.has(key)||engaged.has(key)){
      delete sent[key];
      continue;
    }
    if(!target||now-sent[key]<6)continue;
    if(tower&&u.getTypeName()==='Catapult')combatOrder('Attack',[u],{unit:tower});
    else if(escort){
      const point=reachableFrom(u,escort.getX(),escort.getY());
      if(point)combatOrder(dist(pos(u),target)>7?'Move':'AMove',[u],point);
    }else combatOrder('AMove',[u],{x:target.x,y:target.y});
    sent[key]=now;
  }
}

// Engines can disagree in the last digits of atan2 and trig. Quantize the
// resulting direction before tile selection, path checks or order generation.
// Keep more precision here than in scores so long offsets stay accurate.
function directionCos(angle) { return Math.round(Math.cos(angle)*1e9)/1e9; }
function directionSin(angle) { return Math.round(Math.sin(angle)*1e9)/1e9; }
// Compare movement scores at the same precision on every engine.
function movementScore(value) { return Math.round(value*1e4)/1e4; }

if (!scope.seven) {
  scope.seven = {
    chatDebug:scope.venibotSelection?.debug, config: SEVEN_CONFIG, model: createSevenPredictor(), phase: 0, phaseHistory: [],
    memory: {}, pending: {}, investments: {}, jobs: {}, jobMines:scope.venibotSelection?.mines || {}, repairs: {}, orders: {}, squads: {},
    assignment: {}, raids: {}, nextScout: SEVEN_CONFIG.scoutStart, scoutIndex: 0, lastDebug: -99,
    spotTry: 0, maxed: false, launched: false, predictions: {}, nextPrediction: {},
    stats: {lostBuildings: 0, failedBuilds: 0, recoveredBuilds: 0, predictionCalls: 0}
  };
}
var S = scope.seven, C = S.config, P = S.model;
var now = scope.getCurrentGameTimeInSec(), me = scope.getMyPlayerNumber();
var id = u => u.getUnitID();
var byId = (a,b) => id(a)-id(b);
var pos = u => ({x: u.getX(), y: u.getY()});
// Field(px,py,true) uses ceil. The Scope grid APIs truncate their arguments.
function reachableFrom(u,x,y) {
  return scope.getClosestReachableField(Math.ceil(u.getX()),Math.ceil(u.getY()),x,y);
}
function mineSurveyTile(scout,point,mine) {
  const height=scope.getHeightLevel(mine.x,mine.y);
  const fromX=Math.ceil(scout.getX()),fromY=Math.ceil(scout.getY());
  const x=Math.round(point.x),y=Math.round(point.y);
  let best=null,bestDistance=Infinity;
  for(let dx=-4;dx<=4;dx++) for(let dy=-4;dy<=4;dy++) {
    const tx=x+dx,ty=y+dy,distance=(tx-point.x)**2+(ty-point.y)**2;
    if(distance>=bestDistance || tx<1 || ty<1 || tx>=mapIntel.width || ty>=mapIntel.height) continue;
    if(scope.getHeightLevel(tx,ty)!==height || !scope.positionIsPathable(tx,ty) || !scope.isReachable(fromX,fromY,tx,ty)) continue;
    best={x:tx,y:ty}; bestDistance=distance;
  }
  return best;
}
function onWalkableField(u) {
  return scope.positionIsPathable(Math.ceil(u.getX()),Math.ceil(u.getY()));
}
var dist = P.distance;
var own = scope.getUnits({player: me}).sort(byId);
var buildings = scope.getBuildings({player: me}).sort(byId);
var workers = own.filter(u => u.getTypeName() === 'Worker');
var army = own.filter(u => ['Archer','Catapult'].includes(u.getTypeName()));
var byID = {};
own.concat(buildings).forEach(u => { byID[id(u)] = u; });
var typed = type => buildings.filter(b => b.getTypeName() === type);
var done = type => typed(type).filter(b => !b.isUnderConstruction());
var mines = scope.getBuildings({type: 'Goldmine'}).sort(byId);
const initialCastle=done('Castle')[0];
if(!S.mapIntel) {
  const origin=initialCastle || buildings[0] || own[0];
  if(!origin) return;
  S.mapIntel=createMapIntel(scope,pos(origin),mines,dist);
  S.start=S.mapIntel.starts[me] || pos(origin);
}
const mapIntel=S.mapIntel;
var start=S.start;
if (S.startingCastleId === undefined && initialCastle) S.startingCastleId=id(initialCastle);
var home = initialCastle ? pos(initialCastle) : start;
var cost = type => scope.getTypeFieldValue(type.toLowerCase(), 'cost') || 0;
const purchases=[];
let productionBlock='';
const foggedPads=new Map();
var budget = scope.getGold(), reserved = 0, blocking = '', usedWorkers = {};
var supply = scope.getCurrentSupply(), capacity = scope.getMaxSupply();
// Own player state only. getMaxSupply() is housing capacity, NOT the game's supply cap.
var cap = scope.player.supplyCap;
if (supply >= cap) S.maxed = true;

var {enemyWrappers,enemyBuildings}=observeEnemies();
pursueMainBuilders();
var visible = enemyWrappers.concat(enemyBuildings).map(u => P.snapshot(u, now));
if(visible.some(e=>e.type==='Gatling Gun' || (now<180 && e.type==='Workshop'))){
  S.mechLine=true;
}
// React to fortifications seen on our first push. Preserve Archer
// production against mobile transports and exposed expansions.
if(S.firstAttackAt!==undefined && now-S.firstAttackAt<140 && visible.some(e=>e.type==='Watchtower'))S.fortified=true;
var {memory,visibleIDs}=updateEnemyMemory(visible,enemyBuildings);
updateMapSight(mapIntel,scope,enemyBuildings,start,dist);
const enemyStarts=mapIntel.targets;
const excludedMines=expansionExclusions();
const expansionMines=mines.filter(m=>!excludedMines.has(id(m)));
const homeRank=mineRanking(mapIntel,home,dist);
// Gold mines are normally permanent. Fall back to live geometry on custom maps
// that add, remove or move a mine, without retaining any old wrappers.
let fixedMines=mines.length===mapIntel.sites.length;
function homeSideMine(m) {
  if(!fixedMines) return enemyStarts.every(e=>dist(e,pos(m))>dist(home,pos(m)));
  return mapIntel.byMine[id(m)].enemyDistance>homeRank.distances[id(m)];
}
const towerPlan=planTowerRush();

var observations = own.concat(buildings.filter(b => !b.isUnderConstruction())).map(u => P.snapshot(u, now));
var ownSnapshots = {};
observations.forEach(u => { ownSnapshots[u.id] = u; });
// A returning scout owns its Move order, including between the macro updates.
function combatOrder(name,units,target){
  if(homeDefense.claimed.size)units=units.filter(u=>!homeDefense.claimed.has(id(u)));
  if(S.armyIntel?.id!=null)units=units.filter(u=>id(u)!==S.armyIntel.id);
  if(S.returningScout)units=units.filter(u=>id(u)!==S.returningScout);
  if(S.kitingToCover)units=units.filter(u=>!S.kitingToCover[id(u)]);
  if(!units.length)return false;
  scope.order(name,units,target);
  return true;
}
function scoutCover(scout){
  const bows=army.filter(u=>u.getTypeName()==='Archer' && id(u)!==id(scout));
  const grouped=bows.filter(u=>bows.some(v=>v!==u && dist(pos(u),pos(v))<5));
  const anchors=(grouped.length?grouped:bows).slice().sort((a,b)=>dist(pos(scout),pos(a))-dist(pos(scout),pos(b))||byId(a,b));
  for(const bow of anchors){
    const p=pos(bow),q=reachableFrom(scout,p.x,p.y);
    if(q && dist(q,p)<2)return {point:q,range:bow.getEffectiveValue('range')};
  }
  return null;
}
function wolfCutsOffScout(scout,destination,cover){
  if(!cover)return false;
  const a=ownSnapshots[id(scout)],length=dist(a,destination);
  // Look one decision ahead and allow the Wolves to intercept halfway back.
  const step=Math.min(1,a.speed/Math.max(.01,length));
  const next={x:a.x+(destination.x-a.x)*step,y:a.y+(destination.y-a.y)*step};
  const gap=dist(next,cover.point);
  if(gap<cover.range*.6)return false;
  const halfway={x:(next.x+cover.point.x)/2,y:(next.y+cover.point.y)/2};
  return memory.some(e=>{
    if(e.type!=='Wolf' || now-e.seen>8)return false;
    const reach=e.speed*(1+gap/(2*a.speed))+e.range+e.radius+a.radius;
    if(dist(e,halfway)>reach)return false;
    const walk=scope.getGroundDistance(Math.ceil(e.x),Math.ceil(e.y),Math.ceil(halfway.x),Math.ceil(halfway.y));
    return (walk>0 || dist(e,halfway)<1) && walk<=reach;
  });
}
function returnScout(scout,cover){
  S.returningScout=id(scout);
  S.scoutId=null;
  delete S.orders[id(scout)];
  scope.order('Move',[scout],cover.point);
}
S.unsafeMines=S.unsafeMines||{};
S.surveyedMines=S.surveyedMines||{};
for(let i=0;i<mines.length;i++) {
  const m=mines[i],x=m.getX(),y=m.getY(),site=mapIntel.sites[i];
  if(fixedMines && (id(m)!==site.id || x!==site.x || y!==site.y)) fixedMines=false;
  if(scope.canSeeField(x,y)) {
    const gold=m.getValue('gold');
    S.surveyedMines[id(m)]={time:now,available:gold>0,gold};
  }
}
const surveySafe=m=>!(S.unsafeMines[m.getX()+','+m.getY()]>now);
// Neutral mines' positions are public map information; depletion is read only in vision.
var mineAvailable = m => S.surveyedMines[id(m)]?.available!==false;
var observedPower=e=>P.power(e)*(e.lastPositionCleared?0.15:1)*Math.max(0.25,1-(now-e.seen)/C.memorySeconds);
var bases = typed('Castle').map(b => {
  const p = pos(b);
  let mine;
  if(fixedMines) {
    const rank=p.x===home.x && p.y===home.y ? homeRank : mineRanking(mapIntel,p,dist);
    const nearest=rank.near.find(site=>mineAvailable(mines[site.index]));
    if(nearest) mine=mines[nearest.index];
  } else {
    mine=mines.filter(m=>mineAvailable(m) && dist(pos(m),p)<14)
      .sort((a,b)=>dist(pos(a),p)-dist(pos(b),p)||byId(a,b))[0];
  }
  const threats = memory.filter(e => e.damage > 0 && dist(e,p) < C.threatRadius + Math.min(8,e.uncertainty));
  const threat = threats.reduce((sum,e) => sum+observedPower(e),0);
  const support = observations.filter(u => u.building && u.damage > 0 && dist(u,p)<14).reduce((sum,u) => sum+P.power(u),0);
  return {id: id(b), ...p, mine, finished: !b.isUnderConstruction(), threat, support, threats, workers: 0};
});
// Both strategies use the same observations, base support, militia and
// engagement logic. Only the economic plan and mission assignments differ.
const homeDefense=defendHome(towerPlan);
const activeScout=byID[S.scoutId];
if(activeScout?.getTypeName()==='Archer'){
  const cover=scoutCover(activeScout);
  if(wolfCutsOffScout(activeScout,pos(activeScout),cover)){
    returnScout(activeScout,cover);
    S.nextScout=Math.max(S.nextScout,now+C.scoutFrequency);
  }
} else if(S.returningScout){
  const scout=byID[S.returningScout],cover=scout && scoutCover(scout);
  const point=cover?.point || (scout && reachableFrom(scout,home.x,home.y));
  if(!point || dist(pos(scout),point)<(cover?cover.range*.6:3))delete S.returningScout;
  else returnScout(scout,{point});
}
var totalPower = army.reduce((v,u) => v + P.power(ownSnapshots[id(u)]),0);
const screenBows=army.filter(u=>u.getTypeName()==='Archer' && bases.some(b=>dist(pos(u),b)<20));
const screenWolves=visible.filter(e=>e.type==='Wolf' && screenBows.some(b=>dist(e,pos(b))<22));
const committed=S.committedScreen??={};
// Keep a Worker on its way to its assigned Archer. Once it arrives, the
// ordinary local defense planner owns combat, recovery, and mining again.
function reachedScreenBow(w,bow){
  if(dist(pos(w),pos(bow))>3)return false;
  const path=scope.getGroundDistance(w.getX(),w.getY(),bow.getX(),bow.getY());
  return path>=0 && path<=4;
}
const arrived=S.arrivedScreen??={};
if(screenWolves.length)S.lastScreenWolf=now;
if(!screenBows.length || now-S.lastScreenWolf>3)S.arrivedScreen={};
for(const wid of Object.keys(arrived))if(!byID[wid])delete arrived[wid];
for(const wid of Object.keys(committed)){
  const bow=byID[committed[wid]],w=byID[wid];
  if(!w || !bow || !screenBows.includes(bow) || now-S.lastScreenWolf>3)delete committed[wid];
  else if(reachedScreenBow(w,bow)){
    S.arrivedScreen[wid]=true;
    delete committed[wid];
    delete S.orders[wid];
  }
  else usedWorkers[wid]=true;
}
// Overlapping Castle radii often see the same raid. Allocate a defender budget for it once.
const nearestThreatBase={};
for(const b of bases) {
  b.defenseDemand=0;
  for(const e of b.threats) {
    const previous=nearestThreatBase[e.id];
    if(!previous||dist(b,e)<dist(previous,e)||(dist(b,e)===dist(previous,e)&&b.id<previous.id)) nearestThreatBase[e.id]=b;
  }
}
for(const e of memory) {
  const b=nearestThreatBase[e.id];
  if(b) b.defenseDemand+=observedPower(e);
}
const combatSupply=army.reduce((sum,u)=>sum+scope.getTypeFieldValue(u.getTypeName().toLowerCase(),'supply'),0);
const naturalAnchor=bases.find(b=>b.id===S.naturalId && b.finished);
// Share the recovery posture between guard movement and mine staffing.
const holdTogether=!S.launched && !!naturalAnchor &&
  (army.length<=6 || combatSupply<16);
const mainCastle=done('Castle')[0];
const coveredCastle=baseId=>!holdTogether || baseId===naturalAnchor.id || baseId===id(mainCastle);
var emergency = bases.some(b => b.threat > Math.max(50,totalPower+b.support)*C.emergencyRatio);
var safeBases = bases.filter(b => b.finished && b.mine && b.threat < Math.max(70,totalPower+b.support));
if (!safeBases.length) safeBases = bases.filter(b => b.finished && b.mine);
const buildersAtSite=new Map();
const castleScreeners=new Set();
if(towerPlan){
  const {militia,free,claimed}=homeDefense;
  // Other raiders may reach the miners while the army is busy with towers.
  // Keep construction crews and Workers already on an escort out of the pool.
  const contacts=visible.filter(e=>!e.building&&!e.flying&&e.damage>0&&e.type!=='Wolf'&&!homeDefense.handled.has(e.id)&&
    towerPlan.sites.every(t=>dist(e,t)>=9));
  const guards=defendAssets(homeDefense,{contacts,wallActive:false,canHelp:()=>true});
  const raid=respondToRaids(contacts.filter(e=>!guards.handled.has(e.id)),militia,{
    managed:guards.managedWorkers,
    eligible:new Set(free.map(id)),
    attack:(w,target)=>scope.order('Attack',[w],{unit:target})
  });
  directGuardArchers(militia,guards);
  for(const uid of guards.assigned)if(byID[uid]?.getTypeName()!=='Archer')claimed.add(uid);
  const objective=runTowerEconomy(towerPlan,free.filter(w=>!militia[id(w)]&&!usedWorkers[id(w)]));
  S.debug.workerDefense=raid.workerDefense;
  executeDefenseObjective(objective,towerPlan.state.sent,claimed);
  return;
}
// A surviving Castle can receive deliveries from a distant mine after its own runs dry.
if(!safeBases.length) {
  for(const b of bases.filter(b=>b.finished)) {
    const options=mines.filter(m=>mineAvailable(m) && surveySafe(m) &&
      !memory.some(e=>(e.building||e.damage>0)&&dist(e,pos(m))<14))
      .sort((a,c)=>dist(pos(a),b)-dist(pos(c),b)||id(a)-id(c));
    const worker=workers.find(onWalkableField);
    if(!worker) continue;
    const mine=options.slice(0,6).find(m=>{
      const edge=reachableFrom(worker,m.getX(),m.getY());
      return edge && dist(edge,pos(m))<4;
    });
    if(mine) safeBases.push({...b,mine,remote:true});
  }
}

// Keep the scripted opening until the third Castle is established. Foundations
// count as future mines, and several Castles sharing one mine count only once.
const chat=scope.chatMessages || [];
const selected=scope.venibotSelection?.name;
if(selected==='raiders'||C.forceRaiderOpening) S.raiderOpening=true;
if(selected==='2rax'&&!S.archerOpening) S.archerOpening={trained:[]};
let opening=S.archerOpening && S.phase<4 ? twoBarracksArchers() : regularOpening();
const postOpening=opening.postOpening();
// Recovery miners still count at their assigned mine, but cannot be borrowed
// for a transfer, construction, or a combat job while the Wolves are here.
const wallMineReservations=S.woundedWallMiners || {};
const keepWallMiners=!postOpening && S.is2Den && bases.length<=2 && S.naturalOpening?.wall?.pocket &&
  visible.some(e=>e.type==='Wolf' && bases.some(b=>dist(e,b)<18));
for(const [wid,mine] of Object.entries(wallMineReservations)){
  const w=byID[wid];
  if(!keepWallMiners || !w || w.getCurrentHP()>w.getEffectiveValue('hp')*.25 ||
     !bases.some(b=>b.finished && b.mine && id(b.mine)===mine)){
    delete wallMineReservations[wid];
    continue;
  }
  usedWorkers[wid]=true;
  for(const [site,repair] of Object.entries(S.repairs))if(repair.worker===Number(wid))delete S.repairs[site];
}

if(postOpening && done('Barracks').length>=C.threeBaseBarracks) S.economicTech=true;
const researching=(building,name)=>typed(building).some(b=>b.getUnitTypeNameInProductionQueAt(1)===name);
const started=(building,name)=>scope.getUpgradeLevel(name)>0 || researching(building,name);
if(opening.fourthMineReady()) S.fourMineEconomy=true;
const miningGoal=S.fourMineEconomy ? C.expansion.sustainedMiningBases : C.expansion.openingMiningBases;
const lowMine=m=>S.surveyedMines[id(m)]?.gold<C.expansion.lowMineGold;
const healthyMines=new Set(bases.filter(b=>b.mine && !lowMine(b.mine)).map(b=>id(b.mine)));
const needMiningBase=postOpening && healthyMines.size<miningGoal;
const startMiningBase=needMiningBase && bases.every(b=>b.finished);
const finishedSites=bases.filter(b=>b.finished && b.mine);
let miningSites=finishedSites.concat(safeBases.filter(b=>b.remote));
if(postOpening) {
  // Keep the depleted line working until its replacement is available.
  const byMine=new Map();
  const safeIds=new Set(safeBases.map(b=>b.id));
  miningSites.sort((a,b)=>Number(!safeIds.has(a.id))-Number(!safeIds.has(b.id)) ||
    Number(lowMine(a.mine))-Number(lowMine(b.mine)) || a.id-b.id);
  for(const b of miningSites) if(!byMine.has(id(b.mine))) byMine.set(id(b.mine),b);
  miningSites=Array.from(byMine.values()).slice(0,miningGoal);
  safeBases=safeBases.filter(b=>miningSites.some(site=>site.id===b.id));
}

if(holdTogether) {
  miningSites=miningSites.filter(b=>coveredCastle(b.id));
  safeBases=safeBases.filter(b=>coveredCastle(b.id));
  if(!safeBases.length) safeBases=miningSites.filter(b=>b.finished && b.mine && !b.remote);
}

// All repeated orders pass through a short deterministic lease, avoiding order oscillation.
function order(name, units, target, seconds) {
  for (const u of units) {
    if(mainRaiderGuards?.has(id(u)))continue;
    if(forwardMembers?.has(id(u)) || S.wallSeats?.[id(u)] || committed[id(u)])continue;
    if(blockWorkerPursuit(u,name,target))continue;
    const key = name + ':' + (target && target.unit ? id(target.unit) : target ? Math.round(target.x*2)+','+Math.round(target.y*2) : '');
    const previous = S.orders[id(u)];
    if (previous && previous.key === key && now-previous.time < (seconds || 3)) continue;
    if(!combatOrder(name,[u],target))continue;
    S.orders[id(u)] = {key,time: now};
  }
}
function builderNear(point, allowScout, candidates = workers) {
  return candidates.filter(w => !usedWorkers[id(w)] && (allowScout || id(w)!==S.scoutId) &&
    !Object.values(S.pending).some(p => p.worker===id(w)) &&
    !Object.values(S.repairs).some(r => r.worker===id(w)) &&
    !/^Build |^Repair$/.test(w.getCurrentOrderName() || '') && onWalkableField(w))
    .sort((a,b) => dist(pos(a),point)-dist(pos(b),point) || id(a)-id(b))[0];
}

// Reserve cage defenders before a new construction or mining assignment can take them.
const cageTargets = defendWorkerCages();
const workerPlan=planWorkerDefence(cageTargets);
const {workerRush}=workerPlan;
releaseFactionBuilders(workerPlan.mainLine);
const abandonedHouses=releaseForwardWorkers(workerPlan,'Build Barracks');

// Reconcile actual investments, pending orders and stopped construction each update.
function replaceBuilder(building,departing) {
  const site=pos(building), key=id(building);
  delete S.repairs[key];
  if(isTwoDenTower(building))return;
  const donors=bases.filter(b=>b.finished && b.mine)
    .sort((a,b)=>dist(pos(a.mine),site)-dist(pos(b.mine),site)||a.id-b.id);
  for(const base of donors) {
    const miners=workers.filter(w=>id(w)!==departing && S.jobs[id(w)]===base.id && w.getCurrentOrderName()==='Mine' &&
      !S.naturalCrew?.workers.includes(id(w)) && !S.constructionRecovery[id(w)]);
    const miner=builderNear(site,false,miners);
    if(!miner) continue;
    const crew=S.naturalCrew;
    const screen=crew?.castle===key && builderNear(site,false,crew.workers.map(wid=>byID[wid]).filter(w=>
      w && id(w)!==departing && !S.constructionRecovery[id(w)] && dist(pos(w),site)<10 &&
      !visible.some(e=>e.damage>0 && e.targetId===id(w))));
    const w=screen || miner;
    const approach=reachableFrom(w,site.x,site.y);
    if(!approach || dist(approach,site)>5) continue;
    order('Repair',[w],{unit:building},1);
    S.repairs[key]={worker:id(w),time:now};
    usedWorkers[id(w)]=true;
    if(screen) {
      crew.workers[crew.workers.indexOf(id(screen))]=id(miner);
      delete S.mineralScreens?.[id(screen)];
    }
    break;
  }
}
const recovering=S.constructionRecovery || (S.constructionRecovery={});
const naturalFoundation=bases.find(b=>!b.finished && bases.length===2 && b.id!==S.startingCastleId);
for(const w of workers) {
  const wid=id(w),a=ownSnapshots[wid];
  if(wallMineReservations[wid])continue;
  if(!recovering[wid] && (!naturalFoundation || dist(a,naturalFoundation)>19 ||
    w.getCurrentOrderName()==='Repair' || a.hp===a.maxHP)) continue;
  const pressing=visible.filter(e=>e.damage>0 && P.edge(e,a)<e.range+e.speed*2);
  const focused=pressing.filter(e=>e.targetId===wid);
  // Include the time it takes to fall back into the nearest Archer's line.
  const bows=army.filter(u=>u.getTypeName()==='Archer' && dist(pos(u),a)<16);
  const coverDistance=bows.length?Math.min(...bows.map(u=>dist(pos(u),a))):0;
  const retreatTicks=40+20*coverDistance/a.speed;
  const exposure=focused.reduce((sum,e)=>sum+Math.max(e.damageFloor,e.damage-Math.max(0,a.armor-e.penetration))*
    (1+Math.floor(retreatTicks/e.cooldown)),0);
  const guard=ownSnapshots[S.wallGuard], defending=naturalFoundation && S.investments[naturalFoundation.id]?.defendingBuilder===wid;
  const guarded=defending && guard && dist(a,guard)<=6 && focused.every(e=>e.type==='Wolf');
  const danger=guarded ? 2*focused.reduce((sum,e)=>sum+e.damage,0) : exposure;
  if(focused.length && a.hp<a.maxHP && (a.hp<=danger ||
    (focused.some(e=>e.type!=='Wolf') && !S.naturalCrew?.workers.includes(wid)))) recovering[wid]=now;
  if(recovering[wid]===undefined) continue;
  if(!pressing.length && now-recovering[wid]>=2) {delete recovering[wid];continue;}
  const base=bases.filter(b=>b.finished && b.mine).sort((l,r)=>dist(l,a)-dist(r,a))[0];
  if(base) {
    order('Mine',[w],{unit:base.mine},1); usedWorkers[wid]=true;
    S.jobs[wid]=base.id; S.jobMines[wid]=id(base.mine);
  }
}
buildings.forEach(b => {
  const key = id(b), old = S.investments[key], left = b.getValue('buildTicksLeft');
  if (!old) S.investments[key] = {type:b.getTypeName(), status:'pending', lastProgress:now, left};
  const record = S.investments[key];
  if (b.isUnderConstruction()) {
    const hp = b.getCurrentHP(), hit = b.getLastAttack();
    if (record.foundationSeenAt === undefined) record.foundationSeenAt = now;
    const losingHealth = hp < record.foundationHP;
    record.foundationHP = hp;
    if (hp < 100 && losingHealth && now - record.foundationSeenAt >= 3 && hit && now - hit.time <= 1) {
      scope.order('Cancel', [b]);
      delete S.repairs[key];
      return;
    }
  }
  if(record.workedAt===undefined || record.left!==left) record.workedAt=now;
  if (record.left !== left) {
    record.lastProgress = now;
    delete record.waitingForDefense;
  }
  record.left = left; record.status = b.isUnderConstruction() ? 'pending' : 'completed';
  if(abandonedHouses.has(key)) {delete S.repairs[key];return;}
  if (!b.isUnderConstruction()) { delete record.defendingBuilder; delete S.repairs[key]; return; }
  const builder=byID[record.defendingBuilder] || byID[record.sideWorker] || workers.find(w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===key);
  if(builder) {
    const a=ownSnapshots[id(builder)];
    buildersAtSite.set(a.id,b);
    const relief=S.repairs[key];
    if(relief?.worker===a.id) {
      const gap=dist(a,pos(b));
      if(relief.bestGap===undefined || gap<relief.bestGap-0.5) {
        relief.bestGap=gap;
        record.lastProgress=now;
      }
    }
    const incoming=visible.filter(e=>e.targetId===a.id && e.damage>0 &&
      (b.getTypeName()==='Castle' && e.type==='Wolf' ? wolfNearBuilder(e,a) : P.edge(e,a)<=e.range+e.speed*2));
    if(key===naturalFoundation?.id && dist(a,naturalFoundation)<8 && recovering[a.id]===undefined &&
       !incoming.some(e=>e.type!=='Wolf') && a.hp>2*incoming.reduce((sum,e)=>sum+e.damage,0)){
      const wolf=foundationContact(builder,S.naturalOpening?.wall?.pocket || naturalFoundation,visible);
      if(wolf){
        delete record.sideWorker;
        record.defendingBuilder=a.id;
        usedWorkers[a.id]=true;
        record.lastProgress=now;
        if(builder.getCurrentOrderName()!=='Attack' || builder.getValue('targetUnit')?.id!==wolf.id)
          scope.order('Attack',[builder],{unit:enemyWrappers.find(u=>id(u)===wolf.id)});
        return;
      }
    }
    if(key===naturalFoundation?.id && !incoming.length && recovering[a.id]===undefined &&
       record.sideAttempted!==a.id && positionCastleBuilder(builder,b,record,S.naturalOpening?.wall))return;
    if(record.defendingBuilder!==undefined || record.sideWorker!==undefined){
      if(record.sideWorker!==undefined)record.sideAttempted=a.id;
      delete record.sideWorker;
      delete record.defendingBuilder;
      if(recovering[a.id]!==undefined){replaceBuilder(b,a.id);return;}
      if(!incoming.length){
        scope.order('Repair',[builder],{unit:b});
        usedWorkers[a.id]=true;
        record.lastProgress=now;
        return;
      }
    }
    const danger=isTwoDenTower(b) ? incoming.reduce((n,e)=>n+e.damage,0)*2>=a.hp :
      incoming.length>1 || a.hp<a.maxHP;
    if(incoming.length && left>20 && danger) {
      const mine=bases.filter(base=>base.finished && base.mine).sort((l,r)=>dist(l,a)-dist(r,a))[0];
      if(mine) {
        recovering[a.id]=now;
        order('Mine',[builder],{unit:mine.mine},1);
        S.jobs[a.id]=mine.id; S.jobMines[a.id]=id(mine.mine); usedWorkers[a.id]=true;
        replaceBuilder(b,a.id);
        record.lastProgress=now;
        return;
      }
    }
  }
  if (!isTwoDenTower(b) && now-record.lastProgress >= C.stalledBuildSeconds) {
    const previous = S.repairs[key];
    // A stalled expansion can keep drawing fresh miners into the same raid.
    // Resume after a clear observation, a short memory timeout, or the arrival of guards.
    if(b.getTypeName()==='Castle') {
      const site=pos(b);
      const pressure=memory.filter(e=>!e.building&&e.type!=='Worker'&&e.damage>0&&!e.lastPositionCleared&&
        now-e.seen<25&&dist(e,site)<13)
        .reduce((sum,e)=>sum+P.power(e),0);
      const cover=observations.filter(u=>u.type!=='Worker'&&u.damage>0&&dist(u,site)<12)
        .reduce((sum,u)=>sum+P.power(u),0);
      if(pressure>0 && pressure*C.defenseMargin>cover) {
        record.waitingForDefense=true;
        const returning=previous&&byID[previous.worker];
        if(returning) { move(returning,home); usedWorkers[id(returning)]=true; }
        delete S.repairs[key];
        S.stats.deferredCastleRepairs=(S.stats.deferredCastleRepairs||0)+1;
        return;
      }
    }
    let w = previous && byID[previous.worker];
    if(b.getTypeName()==='Workshop' && now-record.workedAt>=C.buildRetrySeconds){
      const others=workers.filter(u=>id(u)!==previous?.worker && !recovering[id(u)] &&
        !visible.some(e=>e.damage>0 && e.targetId===id(u)));
      const relief=builderNear(pos(b),false,others);
      if(relief && (!w || dist(pos(relief),pos(b))+1<dist(pos(w),pos(b))))w=relief;
    }
    if (!w || (previous && now-previous.time > C.buildRetrySeconds)) w = builderNear(pos(b));
    if (w) {
      order('Repair',[w],{unit:b},4); usedWorkers[id(w)] = true;
      S.repairs[key] = {worker:id(w),time:now}; record.lastProgress = now;
      S.stats.recoveredBuilds++;
    }
  }
});
Object.keys(S.investments).forEach(key => {
  const r=S.investments[key];
  if (!byID[key] && r.status!=='lost') { r.status='lost'; r.lostAt=now; S.stats.lostBuildings++; delete S.repairs[key]; }
});
Object.keys(S.pending).forEach(type => {
  const p = S.pending[type];
  const appeared = typed(type).some(b => { const q=b.getBuildPosition(); return q.x===p.x&&q.y===p.y; });
  if (appeared) {
    if(p.fallbackHouse){
      const fallback=typed('House').find(b=>{const q=b.getBuildPosition();return q.x===p.x && q.y===p.y;});
      S.fallbackHouse=id(fallback);
    }
    delete S.pending[type]; return;
  }
  const builder=byID[p.worker], active=builder && builder.getCurrentOrderName()==='Build '+type;
  const plan=S.naturalOpening;
  // A rejected foundation is refunded before the next CPU update. Its mobile
  // blocker may already have left by the time the builder is idle again.
  if(type==='Castle' && bases.length===1 && builder && !active && now>p.time &&
     plan?.wall && plan.castle?.x===p.x && plan.castle.y===p.y &&
     (plan.castleRetries||0)<2 && scope.canBuildAt(p.x,p.y,'castle')){
    plan.castleRetries=(plan.castleRetries||0)+1;
    delete S.pending.Castle;
    return;
  }
  // A Wolf can enter the footprint after the order. Retry the same site
  // immediately when the engine refunds this opening Castle.
  if(type==='Castle' && bases.length===1 && builder && !active && castleSiteWolf(p)){
    delete S.pending.Castle;
    return;
  }
  if(active) {
    const d=dist(pos(builder),p);
    if(p.bestDistance===undefined || d+1<p.bestDistance) { p.bestDistance=d; p.lastProgress=now; }
  }
  let retry=C.buildRetrySeconds;
  if(type==='House' && capacity-supply<=4) retry=Math.min(retry,8);
  if(active && dist(pos(builder),p)<5) retry=Math.min(retry,C.stalledBuildSeconds+1);
  if (!builder || (!active && now-p.time>2) || now-(p.lastProgress||p.time)>retry) {
    if(type==='Workshop') S.workshopRetry={x:p.x,y:p.y};
    if (active) order('Stop',[builder],null,1);
    delete S.pending[type]; S.stats.failedBuilds++; S.spotTry+=7;
    const rejected=type==='Castle'?plan?.castle:plan?.wall?.[type];
    if(rejected && rejected.x===p.x && rejected.y===p.y) abandonOpeningSite(plan,type);
  } else usedWorkers[p.worker]=true;
});


// The scout records its approach so the rendezvous is on a route it actually walked.
function groupedScout() {
  const state=S.groupedScout ||= {trail:[],checked:[],rallies:{}};
  const owned=new Set();
  const military=visible.filter(e=>!e.building && e.type!=='Worker' && e.damage>0);
  if(military.length && state.firstMilitary===undefined) state.firstMilitary=now;
  if(state.finished || now<210 || !enemyStarts.length) return owned;
  const enemy=enemyStarts[0];
  let detachment=army.filter(u=>!mainRaiderGuards.has(id(u)));
  let bows=detachment.filter(u=>u.getTypeName()==='Archer');
  const finish=reason=>{
    state.finished=reason;
    state.ended=now;
    state.forward=false;
    for(const key of Object.keys(state.rallies)) delete S['militaryRally'+key];
    return owned;
  };
  if(!state.departed) {
    if(state.firstMilitary!==undefined) return finish('military before departure');
    if(!bows.length) return owned;
    state.scout=id(bows[0]);
    state.departed=now;
  }
  const claim=u=>{
    owned.add(id(u));
    delete S.wallSeats?.[id(u)];
    if(id(u)===S.scoutId) { S.scoutId=null; S.nextScout=now+10; }
  };
  const walk=(u,p)=>{
    const q=reachableFrom(u,Math.round(p.x),Math.round(p.y));
    if(q) combatOrder('Move',[u],q);
  };
  if(!state.forward) {
    const scout=byID[state.scout];
    if(!scout || mainRaiderGuards.has(id(scout))) return finish('scout unavailable');
    const sorted=mines.slice().sort((a,b)=>dist(pos(a),enemy)-dist(pos(b),enemy)||byId(a,b));
    const sites=sorted.slice(2,4).sort((a,b)=>dist(pos(a),pos(sorted[1]))-dist(pos(b),pos(sorted[1]))||byId(a,b));
    sites.push(...sorted.slice(4).filter(m=>dist(pos(m),enemy)<=dist(pos(m),home)));
    const site=sites.find(m=>!state.checked.includes(id(m)));
    if(!site || now-state.departed>150) return finish('survey complete');
    if(military.some(e=>dist(e,pos(scout))<14)) return finish('guarded approach');
    // Recognize an expansion seen en route, even when another mine was the destination.
    const castle=enemyBuildings.find(b=>{
      if(b.getTypeName()!=='Castle') return false;
      const nearest=sorted.reduce((best,m)=>dist(pos(m),pos(b))<dist(pos(best),pos(b))?m:best);
      return sites.includes(nearest) && dist(pos(nearest),pos(b))<14;
    });
    claim(scout);
    if(!castle) {
      if(!state.trail.length || dist(pos(scout),state.trail.at(-1))>2) state.trail.push(pos(scout));
      if(state.survey?.mine!==id(site)) {
        const offsets=[[0,0],[0,8],[8,0],[0,-8],[-8,0],[6,6],[6,-6],[-6,6],[-6,-6]];
        const approachDistance=([dx,dy])=>dist(pos(scout),{x:site.getX()+dx,y:site.getY()+dy});
        offsets.sort((a,b)=>approachDistance(a)-approachDistance(b));
        state.survey={mine:id(site),step:0,offsets};
      }
      const survey=state.survey, offsets=survey.offsets;
      if(!survey.arrived && dist(pos(scout),pos(site))<15) survey.arrived=now;
      while(survey.step<offsets.length && (!survey.arrived || now-survey.arrived<24)) {
        const [dx,dy]=offsets[survey.step], x=Math.round(site.getX()+dx),y=Math.round(site.getY()+dy);
        if(x>0 && y>0 && x<mapIntel.width && y<mapIntel.height && !scope.canSeeField(x,y)){
          const q=mineSurveyTile(scout,{x,y},pos(site)) || reachableFrom(scout,x,y);
          if(q && dist(pos(scout),q)>1.5 && !(survey.arrived && survey.step===survey.moving && now-Math.max(survey.since,survey.arrived)>10)){
            if(survey.moving!==survey.step){survey.moving=survey.step;survey.since=now;}
            walk(scout,q);
            return owned;
          }
        }
        survey.step++;
      }
      state.checked.push(id(site));
      return owned;
    }
    state.forward=true;
    state.contact=now;
    state.target=pos(castle);
    state.meet=state.trail.slice().reverse().find(p=>dist(p,state.target)>=19 && dist(p,pos(scout))>=8) || home;
    state.route=state.trail.slice(0,state.trail.indexOf(state.meet)+1);
    if(!state.route.length) state.route.push(state.meet);
    state.rally=state.meet;
  }
  // Account for every reinforcement; only the units at the front share combat orders.
  if(!detachment.length || (military.some(e=>bases.some(b=>b.finished && dist(e,b)<16)) && emergency))
    return finish('home defence or army lost');
  if(!state.handoff && state.firstAttack && S.phase>=3 && done('Castle').length===2 && budget>=cost('Castle')) {
    state.handoff=now;
  }
  if(state.handoff) {
    if(done('Castle').length>=3) {
      state.thirdComplete ??=now;
      if(!state.formed || bows.length<3 || now-(state.lastContact || state.thirdComplete)>35)
        return finish('forward group needs to regroup');
      // The third Castle can mine without recalling an army in contact.
      // Leave newly produced home units available for later expansion escorts.
      if(startMiningBase || S.expansionMission?.number>=4) {
        const reserve=detachment.filter(u=>dist(pos(u),home)<dist(pos(u),state.front))
          .sort((a,b)=>dist(pos(a),home)-dist(pos(b),home)||byId(a,b)).slice(0,4);
        detachment=detachment.filter(u=>!reserve.includes(u));
        bows=detachment.filter(u=>u.getTypeName()==='Archer');
      }
    }
  }
  for(const u of detachment) claim(u);
  const center=units=>({x:units.reduce((n,u)=>n+u.getX(),0)/units.length,y:units.reduce((n,u)=>n+u.getY(),0)/units.length});
  let core=[];
  if(!state.formed) {
    core=bows.filter(u=>dist(pos(u),state.meet)<7);
    if(core.length>=4) {
      state.formed=now;
      state.firstGroup=core.map(id);
      state.front=center(core);
    }
  }
  if(state.formed) {
    const close=bows.filter(u=>dist(pos(u),state.front)<12);
    if(close.length) {
      const lead=close.slice().sort((a,b)=>dist(pos(a),state.front)-dist(pos(b),state.front)||byId(a,b))[0];
      core=close.filter(u=>dist(pos(u),pos(lead))<10);
      state.front=center(core);
    } else {
      state.formed=0;
      state.meet=state.rally;
      core=[];
    }
  }
  if(state.formed) {
    const front=state.front;
    // Keep the route from our side of the map to the current group. Trim the
    // outward leg as the group backtracks, so the rally stays behind the bows.
    const route=state.route;
    const near=route.findIndex(p=>dist(front,p)<3);
    if(near>=0) route.length=near+1;
    if(dist(front,route.at(-1))>=2) route.push({...front});
    function backAlongRoute(distance) {
      let previous=front;
      for(let i=route.length-1;i>=0;i--) {
        distance-=dist(previous,route[i]);
        if(distance<=0) return route[i];
        previous=route[i];
      }
      return route[0];
    }
    const nearby=enemyWrappers.filter(u=>dist(pos(u),front)<23);
    const dangerous=nearby.filter(u=>u.getTypeName()!=='Worker' || dist(pos(u),front)<10);
    const priority=u=>u.getTypeName()==='Catapult'?0:u.getTypeName()==='Worker'?2:1;
    const goal=nearby.slice().sort((a,b)=>priority(a)-priority(b)||dist(pos(a),front)-dist(pos(b),front)||byId(a,b))[0];
    const building=enemyBuildings.slice().sort((a,b)=>dist(pos(a),front)-dist(pos(b),front)||byId(a,b))[0];
    // Read the enemy's motion relative to a fixed point. Our own retreat
    // should not make a pursuing Worker appear to have turned away.
    const previous=state.lastEnemyPositions || {};
    const pursuing=dangerous.filter(e=>{
      if(!core.some(a=>dist(pos(e),pos(a))<6)) return false;
      const old=previous[id(e)];
      return !old || dist(pos(e),front)<=dist(old,front)+.25 ||
        core.some(a=>dist(pos(e),pos(a))<2.8);
    });
    state.lastEnemyPositions=Object.fromEntries(nearby.map(u=>[id(u),pos(u)]));
    const contact=pursuing.some(e=>core.some(a=>dist(pos(e),pos(a))<4.5));
    // A mine remains a useful place to regain vision when Workers have
    // disappeared. Walking to its edge avoids auto-attacking an empty Barracks.
    const mineAt=p=>mines.slice().sort((a,b)=>dist(pos(a),p)-dist(pos(b),p)||byId(a,b))[0];
    const exposedCastle=enemyBuildings.filter(b=>b.getTypeName()==='Castle')
      .sort((a,b)=>dist(pos(a),front)-dist(pos(b),front)||byId(a,b))[0];
    if(exposedCastle) state.target=pos(exposedCastle);
    else if(scope.canSeeField(state.target.x,state.target.y)) state.target=enemy;
    if(nearby.length || exposedCastle && dist(pos(exposedCastle),front)<16) state.lastContact=now;
    const mine=mineAt(state.target);
    const searchPoint=mine ? pos(mine) : state.target;
    const target=goal;
    const ready=core.filter(a=>ownSnapshots[id(a)].ready<=2);
    // A chasing Worker can be shot during the withdrawal without turning
    // uphill to follow it. Concentrate ready bows on a single in-range unit.
    const shots=nearby.map(u=>{
      const snapshot=P.snapshot(u,now);
      const shooters=ready.filter(a=>P.edge(ownSnapshots[id(a)],snapshot)<=ownSnapshots[id(a)].range);
      return {u,shooters};
    }).filter(s=>s.shooters.length>=Math.ceil(core.length/2));
    shots.sort((a,b)=>priority(a.u)-priority(b.u) || a.u.getCurrentHP()-b.u.getCurrentHP() ||
      b.shooters.length-a.shooters.length || byId(a.u,b.u));
    if(state.withdraw && (!pursuing.length || dist(front,state.withdraw)<3)) {
      if(!pursuing.length && goal) state.earlyTurns=(state.earlyTurns||0)+1;
      delete state.withdraw;
    }
    if(!state.withdraw && contact && ready.length<Math.ceil(core.length/2))
      state.withdraw=backAlongRoute(6);
    if(state.withdraw) {
      const shot=shots[0];
      const firing=new Set(shot?.shooters || []);
      if(shot) combatOrder('Attack',shot.shooters,{unit:shot.u});
      for(const u of core) if(!firing.has(u)) walk(u,state.withdraw);
      state.kites=(state.kites||0)+1;
    } else if(target) {
      const focus=shots[0]?.u || target;
      const switching=core.filter(a=>a.getCurrentOrderName()!=='Attack' || a.getValue('targetUnit')?.id!==id(focus));
      if(switching.length) combatOrder('Attack',switching,{unit:focus});
      state.firstAttack ??=now;
    } else {
      if(dist(front,searchPoint)>5) for(const u of core) walk(u,searchPoint);
      else if(building && building.getTypeName()==='Castle') combatOrder('Attack',core,{unit:building});
      else for(const u of core) walk(u,exposedCastle ? pos(exposedCastle) : enemy);
    }
    const back=backAlongRoute(7);
    const rally=reachableFrom(core[0],Math.round(back.x),Math.round(back.y));
    if(rally && dist(rally,state.rally)>3) state.rally=rally;
    for(const cat of detachment.filter(u=>u.getTypeName()==='Catapult' && dist(pos(u),front)<22)){
      const self=ownSnapshots[id(cat)];
      const safe=nearby.filter(u=>!self.friendlyFire || !detachment.some(a=>dist(pos(a),pos(u))<self.splash+ownSnapshots[id(a)].radius));
      const distance=u=>Math.max(0,dist(pos(cat),pos(u))-self.radius-u.getEffectiveValue('radius'));
      const fireable=safe.filter(u=>distance(u)<=self.range && distance(u)>=self.minRange);
      const pool=fireable.length ? fireable : safe;
      const siegeTarget=pool.sort((a,b)=>priority(a)-priority(b)||a.getCurrentHP()-b.getCurrentHP()||distance(a)-distance(b)||byId(a,b))[0] ||
        (!nearby.length && exposedCastle && dist(pos(exposedCastle),front)<10 ? exposedCastle : null);
      if(siegeTarget) {
        if(cat.getCurrentOrderName()!=='Attack' || cat.getValue('targetUnit')?.id!==id(siegeTarget))
          scope.order('Attack',[cat],{unit:siegeTarget});
        state.siegeJoined ??=now;
      } else walk(cat,state.rally);
      core.push(cat);
    }
  }
  const inAction=new Set(state.formed?core.map(id):[]);
  for(const u of detachment) if(!inAction.has(id(u))) {
    if(dist(pos(u),state.rally)>2.5) walk(u,state.rally);
    else if(!state.formed && u.getCurrentOrderName()!=='Hold Position') combatOrder('Hold Position',[u]);
  }
  for(const b of done('Barracks').concat(done('Workshop'))) {
    const last=state.rallies[id(b)];
    if(!last || dist(last,state.rally)>2) {
      combatOrder('Move',[b],state.rally);
      state.rallies[id(b)]={...state.rally};
    }
  }
  return owned;
}

var mainRaiderGuards=pursueMainRaider();
var forwardMembers=groupedScout();
observeTwoDen();
const earlyDens=C.emergencySecondBarracks && now<165 && memory.filter(e=>e.type==='Wolves Den'&&now-e.seen<60).length>=2;
function crowdsRamp(x,y,size) {
  const cache=S.rampSites||(S.rampSites={});
  const key=x+','+y+','+size;
  if(cache[key]!==undefined) return cache[key];
  const gap=C.rampClearance;
  for(let tx=x-gap;tx<x+size+gap;tx++) {
    for(let ty=y-gap;ty<y+size+gap;ty++) {
      if(scope.fieldIsRamp(tx,ty)) return cache[key]=true;
    }
  }
  return cache[key]=false;
}

let castleSurvey=null, castleReserve=0;
const buildingDeniesMine=(enemy,mine)=>enemy.building && dist(enemy,mine)<13;
if(S.naturalOpening===undefined && bases.length===1 && !S.raiderOpening && !S.archerOpening)
  S.naturalOpening=planNaturalOpening();
const openingPlan=!S.proxyOpening && !S.raiderOpening && !S.archerOpening && S.naturalOpening;
if(openingPlan && (openingPlan.fallbackWall || openingPlan.wall) && bases.length===2){
  const castle=typed('Castle').find(b=>id(b)!==S.startingCastleId);
  const pad=castle?.getBuildPosition(),layout=openingPlan.fallbackWall || openingPlan.wall;
  if(pad && (openingPlan.fallbackWall || layout.Castle.x!==pad.x || layout.Castle.y!==pad.y)){
    openingPlan.wall=offsetCastlePocket(openingPlan,layout,castle);
    openingPlan.castle={x:pad.x,y:pad.y};
    delete openingPlan.fallbackWall;
  }
}
if(openingPlan) for(const type of ['House','Barracks','Castle']){
  if(type==='Castle'?bases.length>=2:typed(type).length>0) openingPlan.completed[type]=true;
}
// A forward Den can send its first Wolf into the expansion before the Castle is funded.
const mainMineBase=bases.find(b=>b.id===S.startingCastleId && b.mine);
if(mainMineBase && (now<145 || (S.is2Den && now<165)) &&
   visible.some(e=>e.type==='Wolf' && dist(e,mainMineBase)<42))
  S.earlyWolfAt=now;
const earlyWolves=mainMineBase && now-S.earlyWolfAt<140 && bases.length<=2;
// A late tower needs cover past the fourth Archer. Let a larger army
// break the hold even when terrain leaves no tower site.
const defendOutpost=earlyWolves && bases.length===1 &&
  (army.length<4 || (army.length<6 && !done('Watchtower').length));
const expansionMission=S.expansionMission=defendOutpost ? null : planOpeningExpansion();
const missionBuilder=expansionMission && byID[expansionMission.builder];
const independentNatural=expansionMission?.independentBuilder && !S.proxyOpening;
if(expansionMission) {
  S.scoutId=null;
  if(missionBuilder && !S.pending.Castle && bases.length<expansionMission.number) usedWorkers[id(missionBuilder)]=true;
}
function onFootprint(a,p,size) {
  return a.x>=p.x-1-a.radius && a.x<=p.x-1+size+a.radius &&
    a.y>=p.y-1-a.radius && a.y<=p.y-1+size+a.radius;
}
function canClearSite(a) {
  return !a.building && !a.flying && a.speed>0 &&
    !/^Build |^Repair$/.test(byID[a.id].getCurrentOrderName()||'');
}

// The scout and the opening fallback rank mines by the same walk from home.
function mineRouteCosts(scout,points) {
  const from=reachableFrom(scout,home.x,home.y), costs={};
  if(from) for(const p of points) {
    const to=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
    const length=to && dist(to,p)<4 ? scope.getGroundDistance(from.x,from.y,to.x,to.y) : -1;
    costs[p.x+','+p.y]=length>=0?length:Infinity;
  }
  return costs;
}
const compareHomeDistance=(a,b)=>dist(a,home)-dist(b,home)||a.x-b.x||a.y-b.y;

// Classify points against the wall the opening planner actually selected.
function shelteredByOpeningWall(p,wall) {
  if(!wall?.pocket || !wall.House || !wall.Castle)return false;
  const house={x:wall.House.x,y:wall.House.y},castle={x:wall.Castle.x+1,y:wall.Castle.y+1};
  if(dist(home,p)<=15 && dist(home,p)<dist(castle,p))return true;
  if(dist(castle,p)>15)return false;
  const side=q=>(castle.x-house.x)*(q.y-house.y)-(castle.y-house.y)*(q.x-house.x);
  const axis={x:castle.x-house.x,y:castle.y-house.y};
  const along=((p.x-house.x)*axis.x+(p.y-house.y)*axis.y)/(axis.x*axis.x+axis.y*axis.y||1);
  return along>=-.15 && along<=1.15 && side(wall.pocket)*side(p)>0;
}
function placement(type,base) {
  const size = scope.getTypeFieldValue(type.toLowerCase(),'size') || 3;
  const rushBuilding=workerRush && (type==='House' || type==='Barracks');
  if(rushBuilding)base=home;
  if(!rushBuilding && openingPlan && !openingPlan.completed[type] &&
     (type!=='Castle' || (independentNatural && expansionMission.mine===openingPlan.mine))){
    const planned=type==='Castle'?openingPlan.castle:openingPlan.wall?.[type];
    if(planned){
      const {x,y}=planned;
      const firstHouse=type==='House' && !typed('House').length;
      const assigned=firstHouse && byID[openingPlan.houseBuilder];
      const w=assigned && !usedWorkers[id(assigned)] ? assigned :
        type==='Castle'?missionBuilder:builderNear(planned,true);
      if(!w)return null;
      if(firstHouse){
        const price=cost('House');
        if(budget<price)reserved=Math.max(reserved,price);
        if(w!==assigned && budget<price){
          const deposits=openingPlan.houseDeposits??=[];
          deposits.push({time:now,gold:scope.getMinedGold()});
          while(deposits.length>1 && deposits[1].time<=now-8) deposits.shift();
          const income=(scope.getMinedGold()-deposits[0].gold)/Math.max(1,now-deposits[0].time);
          const destination=reachableFrom(w,x+1,y+1);
          const walk=destination && scope.getGroundDistance(w.getX(),w.getY(),destination.x,destination.y);
          const speed=ownSnapshots[id(w)].speed;
          if(!walk || walk<0 || speed<=0 || budget+income*walk/speed<price)return null;
        }
        openingPlan.houseBuilder=id(w);
        usedWorkers[id(w)]=true;
        if(budget<price && dist(pos(w),planned)>2)move(w,{x:x+1,y:y+1});
      }
      const visible=[[x,y],[x+size-1,y],[x,y+size-1],[x+size-1,y+size-1]].every(([cx,cy])=>scope.canSeeField(cx,cy));
      if(!visible){
        const distance=dist(pos(w),planned);
        let survey=openingPlan.survey;
        if(!survey || survey.type!==type || survey.worker!==id(w) || distance<survey.distance-1)
          survey=openingPlan.survey={type,worker:id(w),distance,since:now};
        if(now-survey.since<12){
          usedWorkers[id(w)]=true;
          move(w,{x:x+1,y:y+1});
          return null;
        }
      } else if(scope.canBuildAt(x,y,type.toLowerCase())){
        delete openingPlan.survey;
        return {x,y,worker:w};
      }
      if(firstHouse)delete openingPlan.houseBuilder;
      abandonOpeningSite(openingPlan,type);
      if(type==='Castle' && openingPlan.castle)return null;
    }
  }
  let anchors = bases.length ? bases.map(b => ({x:b.x,y:b.y})) : [home];
  if (base) anchors=[base];
  const recoveringWorkshop=type==='Workshop' && S.workshopRetry;
  if(recoveringWorkshop) anchors=[home];
  if (type==='Watchtower' && base && base.mine) {
    const mine=pos(base.mine);
    const length=Math.max(1,dist(base,mine)),bias=S.is2Den && base.id===S.naturalId ? 1.5/length : 0;
    anchors=[{x:(base.x+mine.x)/2+bias*(mine.x-base.x),y:(base.y+mine.y)/2+bias*(mine.y-base.y)}];
  }
  if(type!=='Castle'&&anchors.length>1) {
    const offset=Math.floor(now/8)%anchors.length;
    anchors=anchors.slice(offset).concat(anchors.slice(0,offset));
  }
  if (type==='Castle') {
    anchors = expansionMines.filter(m => (expansionMission || surveySafe(m)) && (!postOpening || !lowMine(m)) && S.surveyedMines[id(m)]?.available && now-S.surveyedMines[id(m)].time<75 && !bases.some(b => dist(b,pos(m))<14) &&
      !memory.some(e => buildingDeniesMine(e,pos(m)) || (!expansionMission && !e.building && dist(e,pos(m))<10))).map(m => ({...pos(m),mine:id(m)}));
    anchors.sort((a,b) => dist(a,home)-dist(b,home) || a.mine-b.mine);
    if(expansionMission) anchors=anchors.filter(a=>a.mine===expansionMission.mine);
    if(anchors.length>1) {
      const offset=Math.floor(now/8)%anchors.length;
      anchors=anchors.slice(offset).concat(anchors.slice(0,offset));
    }
  }
  let attempts=0, hostileFootprint=false;
  search: for (const a of anchors) {
    const secondCastle=type==='Castle'&&bases.length===1;
    const towardHome=secondCastle?Math.atan2(home.y-a.y,home.x-a.x):0;
    // Ring enumeration varies after failed orders, with a strict placement work budget.
    for (let j=0;j<160;j++) {
      if (++attempts>C.placementBudget) break search;
      const k=(j+S.spotTry)%160, ring=type==='Castle' ? 9+Math.floor(k/32) :
        type==='Watchtower' ? 3+Math.floor(k/20) : 6+Math.floor(k/20)*2;
      const n=type==='Castle'?32:20,index=k%n;
      const offset=secondCastle?Math.ceil(index/2)*(index%2?1:-1):index;
      const angle=towardHome+offset*Math.PI*2/n;
      const p={x:Math.round(a.x+directionCos(angle)*ring-size/2),y:Math.round(a.y+directionSin(angle)*ring-size/2)};
      // Expansion Castles and the initial three wall foundations have their own sites.
      // At three finished Castles, the opening wall can run out of room for Houses and production.
      if(type!=='Castle' && openingPlan?.wall?.pocket && done('Castle').length<3){
        const last=size-1;
        if(![[0,0],[last,0],[0,last],[last,last]].every(([dx,dy])=>
          shelteredByOpeningWall({x:p.x+dx-.5,y:p.y+dy-.5},openingPlan.wall)))continue;
      }
      if(recoveringWorkshop && dist(p,S.workshopRetry)<size)continue;
      if(recoveringWorkshop || (type==='House' && base) || rushBuilding){
        const center={x:p.x-1+size/2,y:p.y-1+size/2};
        if(rushBuilding && dist(center,home)>12)continue;
        if(memory.some(e=>e.damage>0 && !e.lastPositionCleared && (e.building || now-e.seen<12) && dist(e,center)<Math.max(9,e.range+3)))continue;
        const mine=bases.find(b=>b.id===S.startingCastleId)?.mine;
        if(mine && dist(center,pos(mine))+dist(center,home)<dist(home,pos(mine))+size+1)continue;
      }
      if(secondCastle&&bases[0].mine) {
        const center={x:p.x-1+size/2,y:p.y-1+size/2};
        if(dist(center,pos(bases[0].mine))<=dist(center,a)) continue;
      }
      if (type==='Watchtower' && base && base.mine) {
        const mine=pos(base.mine), dx=mine.x-base.x,dy=mine.y-base.y;
        // Keep the mine entrances and the full width of the hauling lane clear.
        if(S.is2Den && base.id===S.naturalId){
          const center={x:p.x-1+size/2,y:p.y-1+size/2};
          if(dist(center,mine)<4.4)continue;
          let blocksLane=false;
          for(let x=p.x;x<p.x+size;x++)for(let y=p.y;y<p.y+size;y++){
            const along=Math.max(0,Math.min(1,((x-.5-base.x)*dx+(y-.5-base.y)*dy)/(dx*dx+dy*dy||1)));
            if(Math.hypot(x-.5-base.x-along*dx,y-.5-base.y-along*dy)<1.7)blocksLane=true;
          }
          if(blocksLane)continue;
        }
        const t=Math.max(0,Math.min(1,((p.x+size/2-base.x)*dx+(p.y+size/2-base.y)*dy)/Math.max(1,dx*dx+dy*dy)));
        if(dist({x:p.x+size/2,y:p.y+size/2},{x:base.x+t*dx,y:base.y+t*dy})<2.5) continue;
      }
      if (p.x<2||p.y<2||p.x+size>=mapIntel.width||p.y+size>=mapIntel.height) continue;
      // Keep each expansion on its gold mine's level.
      if(type==='Castle' && scope.getHeightLevel(p.x-1+size/2,p.y-1+size/2)!==scope.getHeightLevel(a.x,a.y)) continue;
      if (!scope.canSeeField(p.x,p.y) || !scope.canSeeField(p.x+size-1,p.y+size-1) ||
          (type==='Castle' && (!scope.canSeeField(p.x+size-1,p.y)||!scope.canSeeField(p.x,p.y+size-1)))) {
        if(type==='Castle' && expansionMission && !crowdsRamp(p.x,p.y,size)){
          const corners=[[p.x,p.y],[p.x+size-1,p.y],[p.x,p.y+size-1],[p.x+size-1,p.y+size-1]];
          if(corners.every(([x,y])=>!scope.canSeeField(x,y) || scope.getHeightLevel(x,y)===scope.getHeightLevel(a.x,a.y))){
            const q={x:p.x-1+size/2,y:p.y-1+size/2};
            foggedPads.set(q.x+','+q.y,q);
          }
        }
        if(type==='Castle' && (secondCastle || S.commander?.objective==='expand') && !castleSurvey && S.surveyMine===a.x+','+a.y && !crowdsRamp(p.x,p.y,size) &&
           !(S.surveySkip?.until>now && S.surveySkip.x===p.x && S.surveySkip.y===p.y)) {
          castleSurvey={x:p.x,y:p.y,mine:S.surveyMine,size};
        }
        continue;
      }
      if (Object.values(S.pending).some(q => dist(p,q)<size+3)) continue;
      // Leave traversable production exits instead of eventually walling the army in.
      if(buildings.some(b=>{
        const q=b.getBuildPosition(),n=b.getFieldValue('size'),gap=C.buildingGap;
        return !(p.x+size+gap<=q.x||q.x+n+gap<=p.x||p.y+size+gap<=q.y||q.y+n+gap<=p.y);
      })) continue;
      if (!scope.canBuildAt(p.x,p.y,type.toLowerCase())) {
        if (secondCastle && S.openingMine?.x===a.x && S.openingMine.y===a.y &&
            enemyBuildings.some(b=>{
              const q=b.getBuildPosition(), n=b.getFieldValue('size');
              return q.x<p.x+size && p.x<q.x+n && q.y<p.y+size && p.y<q.y+n;
            })) hostileFootprint=true;
        continue;
      }
      if (crowdsRamp(p.x,p.y,size)) continue;
      if(type==='Workshop') {
        // The rally can change sides after the rush. Leave two tiles around
        // the entire footprint so siege can turn the corner after spawning.
        let clear=true;
        for(let x=p.x-2;clear && x<p.x+size+2;x++) for(let y=p.y-2;y<p.y+size+2;y++) {
          if(x>=p.x && x<p.x+size && y>=p.y && y<p.y+size) continue;
          if(x<1 || y<1 || x>=mapIntel.width-1 || y>=mapIntel.height-1 ||
             !scope.positionIsPathable(x,y)) { clear=false; break; }
        }
        if(!clear) continue;
      }
      const w=type==='Castle' && expansionMission ? missionBuilder : builderNear(p,type==='Castle');
      if (!w) return null;
      // The engine only pushes idle blockers. Miners crossing a House site can
      // keep its builder waiting even after it reaches the footprint.
      if(observations.some(u=>!u.building && u.id!==id(w) && (u.type!=='Worker'||type==='House') &&
        onFootprint(u,p,size) && !(type==='Castle' && S.commander?.objective==='expand' && canClearSite(u)))) continue;
      const edgePoint=reachableFrom(w,p.x-1,p.y-1);
      if (!edgePoint || dist(edgePoint,p)>4 || !scope.isReachable(Math.ceil(w.getX()),Math.ceil(w.getY()),edgePoint.x,edgePoint.y)) continue;
      if (type==='Castle') {
        const mineEdge=reachableFrom(w,a.x-3,a.y);
        if (!mineEdge || dist(mineEdge,a)>5 || scope.getGroundDistance(edgePoint.x,edgePoint.y,mineEdge.x,mineEdge.y)>18) continue;
      }
      // Check the final viable candidate, after cheap exits. Planned wall pads
      // have their own connectivity test and return before this search.
      if(!keepsPassage(p,type.toLowerCase()))continue;
      return {...p,worker:w};
    }
  }
  if(type==='Castle' && bases.length===1 && S.retakeNatural && S.naturalPad && !workerRush &&
     independentNatural && anchors.length && !hostileFootprint && !scope.castleGuard){
    const retry=recoverNaturalPad(scope,S.naturalPad,expansionMission,missionBuilder,size);
    if(retry)return retry;
  }
  if (hostileFootprint) S.blockedNaturalFootprint=true;
  return null;
}
let castleFight=null;
function castleSiteWolf(site){
  const size=scope.getTypeFieldValue('castle','size');
  return visible.find(e=>e.type==='Wolf' && Math.hypot(
    Math.max(site.x-1-e.x,0,e.x-(site.x-1+size)),
    Math.max(site.y-1-e.y,0,e.y-(site.y-1+size)))<e.radius);
}
let productionFinished=false, secondBarracksRequested=false;
function ensure(type,count,base) {
  if(type==='Watchtower')return;
  if(type==='Castle' && count===3 && expansionMission?.archerSurvey && !expansionMission.covered)return false;
  if (typed(type).length>=count || S.pending[type]) return true;
  if(lightWolfWall && naturalFoundation) return false;
  if(type==='Barracks' && typed('Barracks').length===1){
    if(!productionFinished){
      secondBarracksRequested=true;
      return false;
    }
    // Keep the next Archer funded after filling this update's production queues.
    if(budget-reserved<cost('Barracks')+cost('Archer'))return false;
  }
  if ((type==='Barracks'||type==='Workshop')&&!done('House').length) { blocking='waiting for finished House'; return false; }
  const site=placement(type,base);
  if (!site) { blocking='no visible safe reachable site / builder for '+type; return false; }
  if(type==='Castle') S.viableExpansion={x:site.x+1.5,y:site.y+1.5,time:now};
  const price=cost(type);
  if(type==='Castle' && count===2 && site.worker===missionBuilder){
    const wolf=castleSiteWolf(site);
    if(wolf){
      reserved=Math.max(reserved,price);
      blocking='Wolf on Castle site';
      const bow=army.find(u=>u.getTypeName()==='Archer' && P.edge(ownSnapshots[id(u)],wolf)<=ownSnapshots[id(u)].range);
      if(bow && P.edge(ownSnapshots[id(site.worker)],wolf)<=2)
        castleFight={worker:site.worker,bow,target:enemyWrappers.find(u=>id(u)===wolf.id)};
      return false;
    }
  }
  if (budget-(type==='Castle'?0:castleReserve)<price) { reserved=Math.max(reserved,price); blocking='saving '+price+' gold for '+type; return false; }
  scope.order('Build '+type,[site.worker],site);
  if (id(site.worker)===S.scoutId) { S.scoutId=null; S.nextScout=now+C.scoutFrequency; }
  S.pending[type]={x:site.x,y:site.y,worker:id(site.worker),time:now};
  if(type==='House' && base===home) S.pending.House.fallbackHouse=true;
  if(type==='Castle') castleReserve=0;
  purchases.push(type);
  usedWorkers[id(site.worker)]=true; budget-=price; return true;
}

// Build a defensive firing position while there is still an army to cover its builder.
const raided=bases.filter(b=>b.finished && b.threats.filter(e=>e.seen===now&&!e.building&&e.type!=='Worker'&&dist(e,b)<16).length>=2)
  .sort((a,b)=>b.threat-a.threat||a.id-b.id)[0];
// Keep the construction screen in contact while the Wolves are occupied.
// Reserve its orders before the asset planner can send it to a meeting point.
// Reserve one Worker for a paid tower. Release a threatened builder to defence,
// and pick the next Worker by travel time and health while the screen fights.
for(const tower of typed('Watchtower').filter(b=>b.isUnderConstruction() && isTwoDenTower(b))){
  const key=id(tower),site=pos(tower);
  const miningNatural=bases.find(b=>b.id===S.naturalId && b.finished);
  const raiding=visible.filter(e=>e.type==='Wolf' && dist(site,e)<16);
  const committed=w=>miningNatural && raiding.length && dist(pos(w),miningNatural)<13 &&
    raiding.some(e=>dist(pos(w),e)<7);
  S.investments[key].twoDenTower=true;
  const assigned=workers.filter(w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===key && !usedWorkers[id(w)]);
  const current=assigned.sort((a,b)=>dist(pos(a),site)-dist(pos(b),site)||byId(a,b))[0];
  if(current){
    const a=ownSnapshots[id(current)];
    if(!committed(current) && !visible.some(e=>e.targetId===a.id && e.damage>0 && P.edge(e,a)<=e.range+1 && a.hp<.4*a.maxHP))
      usedWorkers[a.id]=true;
    const pressured=visible.some(e=>e.damage>0 && e.targetId===a.id && P.edge(e,a)<=e.range+2);
    if(assigned.length>=2 || (!pressured && now-S.investments[key].lastProgress<C.stalledBuildSeconds))continue;
  }
  delete S.repairs[key];
  let best=null,score=Infinity;
  for(const w of workers){
    const wid=id(w),a=ownSnapshots[wid];
    if(!['Mine','Stop'].includes(w.getCurrentOrderName()) || committed(w) || wid===S.expansionMission?.builder || recovering[wid]!==undefined || S.mineralScreens?.[wid] ||
       (S.naturalCrew?.workers.includes(wid) || w.getCurrentOrderName()==='Attack') &&
       visible.some(e=>e.type==='Wolf' && dist(a,e)<7) ||
       !builderNear(site,false,[w]) || visible.some(e=>e.damage>0 && e.targetId===wid && P.edge(e,a)<e.range+2))continue;
    const edge=reachableFrom(w,site.x,site.y);
    if(!edge || dist(edge,site)>3)continue;
    const travel=scope.getGroundDistance(w.getX(),w.getY(),edge.x,edge.y);
    const rank=travel+(1-a.hp/a.maxHP)*18;
    if(rank<score){best=w;score=rank;}
  }
  // Let the current builder keep hammering while relief approaches.
  if(!best)continue;
  order('Repair',[best],{unit:tower},1);
  S.repairs[key]={worker:id(best),time:now};
  usedWorkers[id(best)]=true;
}
function coverFoundation(w,contact) {
  const wid=id(w);
  if(recovering[wid] || S.evacuatingWorkers?.[wid]===now ||
    Object.values(S.repairs).some(r=>r.worker===wid) ||
    /^Build |^Repair$/.test(w.getCurrentOrderName()||'')) return;
  if(contactMine(w))return;
  if(w.getCurrentOrderName()==="Mine" && dist(pos(w),contact)>3 && !visible.some(e=>e.type==="Wolf" && ownSnapshots[e.targetId] && P.edge(e,ownSnapshots[e.targetId])<=e.range+1.5))return;
  if(screenArchers(w,contact).length) order('Attack',[w],{unit:enemyWrappers.find(e=>id(e)===contact.id)},1);
  else if(w.getCurrentOrderName()!=='AMove' || !S.naturalCrew.covering?.includes(wid)) move(w,contact,'AMove');
  castleScreeners.add(wid);
  usedWorkers[wid]=true;
}
const nearbyWolves=naturalFoundation ? visible.filter(e=>e.type==='Wolf' && dist(e,naturalFoundation)<9) : [];
const {naturalSiteForGuard,wallCover,wolfOpening,nearbyPack,wallWolves,oneWolfGuard,lightWolfWall,groupWallDefense,wolfGuardLimit}=planWolfScreen();
const previousWolfGuards=new Set(S.wolfGuards);
const guardSite=naturalSiteForGuard || home;
S.wolfGuards=wolfOpening && (nearbyPack.length || (!S.is2Den && oneWolfGuard)) ? workers.filter(w=>!buildersAtSite.has(id(w)) &&
  !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && id(w)!==S.scoutId &&
  !Object.values(S.pending).some(p=>p.worker===id(w)) && !Object.values(S.repairs).some(p=>p.worker===id(w)))
  .sort((a,b)=>Number(previousWolfGuards.has(id(b)))-Number(previousWolfGuards.has(id(a))) ||
    dist(pos(a),guardSite)-dist(pos(b),guardSite) || byId(a,b)).slice(0,wolfGuardLimit).map(id) : [];
const canScreenWolf=uid=>!wolfOpening || S.wolfGuards.includes(uid);
if(wolfOpening && S.naturalCrew) S.naturalCrew.workers=S.naturalCrew.workers.filter(canScreenWolf);
if(wolfOpening) for(const wid of Object.keys(committed)) if(!canScreenWolf(Number(wid))) delete committed[wid];
if(lightWolfWall && wallWolves.length) S.wallWolfSeen=now;
if(lightWolfWall) {
  for(const wid of Object.keys(committed)) delete committed[wid];
  delete S.naturalCrew;
}
const attackingCastle=nearbyWolves.find(e=>e.targetId===naturalFoundation.id ||
  (buildersAtSite.has(e.targetId) && id(buildersAtSite.get(e.targetId))===naturalFoundation.id) ||
  (S.naturalCrew?.workers.length && (S.naturalCrew.workers.includes(e.targetId) || ownSnapshots[e.targetId]?.type==='Archer')));
if(attackingCastle && S.naturalCrew) S.naturalCrew.lastContact=now;
const castleContact=attackingCastle || (now-S.naturalCrew?.lastContact<4 && nearbyWolves[0]);
if(castleContact && S.naturalCrew?.castle===naturalFoundation.id) {
  for(const wid of S.naturalCrew.workers) if(byID[wid]) coverFoundation(byID[wid],castleContact);
}
const defence = defendAssets(homeDefense);
const assetGuards = defence.assigned;
S.wallSeats={};
const wall=openingPlan?.wall;
// A pack focusing one Archer can close during its next shot. Reserve the
// retreat until the pack switches targets or the Archer opens firing distance.
delete S.kitingToCover;
if(wolfOpening && wall && !S.launched){
  for(const bow of screenBows){
    const a=ownSnapshots[id(bow)];
    if(a.id===S.returningScout || dist(a,wall.pocket)>18)continue;
    const chasing=nearbyPack.filter(e=>e.targetId===a.id && P.edge(e,a)<a.range);
    if(chasing.length<2 || !chasing.some(e=>P.edge(e,a)<3))continue;
    const guards=workers.filter(w=>S.wolfGuards.includes(id(w)) || buildersAtSite.has(id(w)))
      .filter(w=>dist(pos(w),wall.pocket)<9 && w.getCurrentHP()>w.getEffectiveValue('hp')*.4);
    const allies=guards.concat(screenBows.filter(b=>b!==bow && dist(pos(b),wall.pocket)<10));
    let best=null,score=-Infinity;
    for(let i=0;i<12;i++){
      const angle=i*Math.PI/6,q={x:Math.round(a.x+4*directionCos(angle)),y:Math.round(a.y+4*directionSin(angle))};
      if(!scope.positionIsPathable(q.x,q.y))continue;
      const walk=scope.getGroundDistance(Math.ceil(a.x),Math.ceil(a.y),q.x,q.y);
      if(walk<=0 || walk>5.5)continue;
      const clearance=Math.min(...nearbyPack.map(e=>dist(q,e)));
      const support=Math.min(dist(q,wall.pocket)+2,...allies.map(u=>dist(q,pos(u))));
      const value=Math.min(7,clearance)-.8*support-.35*dist(q,home);
      if(value>score){score=value;best=q;}
    }
    if(best){
      (S.kitingToCover??={})[a.id]=true;
      scope.order('Move',[bow],best);
    }
  }
}
const openingBows=S.openingBows??=[];
for(const u of army)if(openingBows.length<2 && u.getTypeName()==='Archer' && u.getOrigin()==='trained' && !openingBows.includes(id(u)))openingBows.push(id(u));
const atPad=type=>wall && typed(type).find(b=>{const q=b.getBuildPosition();return q.x===wall[type].x && q.y===wall[type].y;});
const wallBarracks=atPad('Barracks'),wallCastle=atPad('Castle'),wallHouse=atPad('House');
const nearWall=wall ? visible.filter(e=>e.damage>0 && dist(e,wall.pocket)<20) : [];
if(nearWall.some(e=>e.type==='Wolf'))S.lastWallWolf=now;
const wallWindow=!S.launched && (S.lastWallWolf===undefined ? now<200 : now-S.lastWallWolf<18) && now<360;
const wallReady=wallWindow && wallBarracks && !wallBarracks.isUnderConstruction() && wallHouse &&
  (wallCastle || (!openingPlan.completed.Castle && !nearWall.length)) && !nearWall.some(e=>e.type!=='Wolf');
// Only take short approaches. If a Wolf can reach the seat or intercept the
// approach, return the Archer to the regular defence and retreat controllers.
function screenedFromWolf(point,foe){
  const length=dist(point,foe);
  if(length<2)return false;
  return workers.some(w=>{
    const p=pos(w),t=((p.x-point.x)*(foe.x-point.x)+(p.y-point.y)*(foe.y-point.y))/(length*length);
    return t>0 && t<1 && Math.hypot(p.x-point.x-t*(foe.x-point.x),p.y-point.y-t*(foe.y-point.y))<1.25;
  });
}
function safeWallStep(from,to,threats=nearWall){
  if(!scope.positionIsPathable(Math.ceil(to.x),Math.ceil(to.y)))return false;
  const length=dist(from,to);
  if(length>10 || !scope.isReachable(Math.ceil(from.x),Math.ceil(from.y),Math.ceil(to.x),Math.ceil(to.y)))return false;
  const route=scope.getGroundDistance(from.x,from.y,to.x,to.y);
  if(length>1 && (route<=0 || route>length+2.1))return false;
  for(const e of threats){
    const along=Math.max(0,Math.min(1,((e.x-from.x)*(to.x-from.x)+(e.y-from.y)*(to.y-from.y))/Math.max(.01,length*length)));
    const q={x:from.x+along*(to.x-from.x),y:from.y+along*(to.y-from.y)};
    if(dist(e,q)<3.1 && scope.getGroundDistance(e.x,e.y,q.x,q.y)<3.5 &&
       !(length<.9 && screenedFromWolf(from,e)))return false;
    // Do not take a path around a building into a Wolf hidden by the straight-line test.
    if(length>1 && route>length+.8 && dist(e,from)+dist(e,to)<route+4)return false;
  }
  return true;
}
// Reserve the next few tiles of each approaching Worker's actual path. Paths
// are stored destination-first and can turn around the Barracks or Castle.
function incomingWorkerLanes(anchors){
  const lanes=[];
  for(const w of workers){
    const path=w.getValue('path');
    let from=pos(w),remaining=6;
    if(!path?.length || !anchors.some(anchor=>dist(from,anchor)<=20))continue;
    for(let i=path.length-1;i>=0 && remaining>0;i--){
      const dx=path[i].px-from.x,dy=path[i].py-from.y,length=Math.hypot(dx,dy);
      if(!length)continue;
      const fraction=Math.min(1,remaining/length);
      lanes.push({from,dx:dx*fraction,dy:dy*fraction,clearance:w.getFieldValue('radius')+.35});
      from={x:path[i].px,y:path[i].py};remaining-=length;
    }
  }
  return lanes;
}
const buildingIds=new Set(buildings.map(id));
const buildingAttackers=visible.filter(e=>e.type==='Wolf' && buildingIds.has(e.targetId));
const laneAnchors=wallReady || lightWolfWall ? [wall.pocket,...buildingAttackers] : buildingAttackers;
const workerLanes=laneAnchors.length ? incomingWorkerLanes(laneAnchors) : [];
function blocksWorkerLane(point,radius){
  return workerLanes.some(({from,dx,dy,clearance})=>{
    const t=Math.max(0,Math.min(1,((point.x-from.x)*dx+(point.y-from.y)*dy)/(dx*dx+dy*dy)));
    return Math.hypot(point.x-from.x-t*dx,point.y-from.y-t*dy)<radius+clearance;
  });
}
if(lightWolfWall) {
  function postUnit(u,point) {
    S.wallSeats[id(u)]=point;
    if(dist(pos(u),point)>.85) combatOrder('Move',[u],point);
    else if(u.getCurrentOrderName()!=='Hold Position') combatOrder('Hold Position',[u]);
  }
  const posts=wallCover.filter(q=>scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y)));
  const seat=wall.pocket;
  const extraBuilder=naturalFoundation && workers.some(w=>
    /^Build |^Repair$/.test(w.getCurrentOrderName()||'') && w.getValue('targetUnit')?.id!==naturalFoundation.id);
  const needGuard=wolfGuardLimit===1 && !extraBuilder;
  const eligible=w=>canScreenWolf(id(w)) && !usedWorkers[id(w)] && !buildersAtSite.has(id(w)) &&
    !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && id(w)!==S.scoutId &&
    !Object.values(S.pending).some(p=>p.worker===id(w)) && !Object.values(S.repairs).some(p=>p.worker===id(w));
  const prior=byID[S.wallGuard];
  const guard=needGuard && (prior && eligible(prior) ? prior :
    builderNear(seat,false,workers.filter(w=>eligible(w) && w.getCurrentOrderName()==='Mine')));
  if(guard) {
    S.wallGuard=id(guard);
    usedWorkers[id(guard)]=true;
    const builder=naturalFoundation && [...buildersAtSite].find(([,site])=>id(site)===naturalFoundation.id);
    const anchor=builder ? ownSnapshots[builder[0]] : seat;
    const post=posts.filter(q=>dist(q,seat)>=1 && !blocksWorkerLane(q,ownSnapshots[id(guard)].radius))
      .sort((a,b)=>dist(a,anchor)-dist(b,anchor))[0] || wall.pocket;
    const a=ownSnapshots[id(guard)];
    // Meet a Wolf entering the defended pocket, including one chasing past
    // the guard. Let the engine acquire and switch targets during the move.
    const intruder=wallWolves.filter(e=>dist(e,post)<=6 &&
      (dist(e,post)<3.5 || screenBows.some(b=>dist(pos(b),e)<5.8)))
      .sort((l,r)=>dist(a,l)-dist(a,r)||l.id-r.id)[0];
    if(intruder && dist(a,post)<=7){
      S.wallSeats[a.id]=post;
      if(guard.getCurrentOrderName()!=='AMove' || !a.targetId)
        combatOrder('AMove',[guard],{x:intruder.x,y:intruder.y});
    } else postUnit(guard,post);
  } else delete S.wallGuard;
} else delete S.wallGuard;
for(const u of army){
  if(S.wallSeats[id(u)])continue;
  if(mainRaiderGuards.has(id(u)))continue;
  if(forwardMembers.has(id(u)) || u.getTypeName()!=='Archer')continue;
  const uid=id(u),bow=ownSnapshots[uid];
  const p=pos(u),occupied=Object.values(S.wallSeats);
  const attacker=buildingAttackers.filter(e=>P.edge(bow,e)<=bow.range+10)
    .sort((a,b)=>a.hp-b.hp || dist(p,a)-dist(p,b) || a.id-b.id)[0];
  if(attacker){
    const range=bow.range+bow.radius+attacker.radius;
    if(dist(p,attacker)<=range){
      S.wallSeats[uid]=p;
      delete S.orders[uid];
      if(u.getCurrentOrderName()!=='Attack' || bow.targetId!==attacker.id)
        combatOrder('Attack',[u],{unit:enemyWrappers.find(e=>id(e)===attacker.id)});
      continue;
    }
    // Look just inside bow range for a short, safe firing approach.
    const posts=[];
    for(let x=Math.ceil(attacker.x-range);x<=attacker.x+range;x++){
      for(let y=Math.ceil(attacker.y-range);y<=attacker.y+range;y++){
        const q={x,y},distance=dist(q,attacker);
        if(distance>range-.2 || distance<range-1.7 || blocksWorkerLane(q,bow.radius) ||
          occupied.some(other=>dist(other,q)<1.1))continue;
        posts.push(q);
      }
    }
    posts.sort((a,b)=>dist(p,a)-dist(p,b) || a.x-b.x || a.y-b.y);
    const threats=visible.filter(e=>e.damage>0 && dist(p,e)<20);
    const post=posts.find(q=>safeWallStep(p,q,threats));
    if(post){
      S.wallSeats[uid]=post;
      delete S.orders[uid];
      combatOrder('Move',[u],post);
      continue;
    }
  }
  if(!(lightWolfWall && screenBows.includes(u)) && !(wallReady && openingBows.includes(uid)))continue;
  // Prefer the protected side of the active Worker fight. Retain a firing
  // position while it still has a screen, including between volleys.
  let seats=wall.cover;
  const wolf=nearWall.filter(e=>e.type==='Wolf').sort((a,b)=>dist(p,a)-dist(p,b)||a.id-b.id)[0];
  if(wolf && dist(p,wolf)<12){
    const score=q=>(screenedFromWolf(q,wolf)?-4:0)+(dist(p,q)<.85?-1.5:0)+Math.abs(dist(q,wolf)-4.7)*.45;
    seats=seats.slice().sort((a,b)=>score(a)-score(b));
  }
  // When Workers make contact at the crossing, cover their actual target.
  // Stay behind the screen and stop moving as soon as the shot is available.
  const fight=nearWall.filter(e=>e.type==='Wolf' && workers.some(w=>dist(pos(w),e)<2.8) &&
    dist(e,wall.pocket)<15).sort((a,b)=>dist(p,a)-dist(p,b)||a.id-b.id)[0];
  if(fight){
    const range=ownSnapshots[uid].range+ownSnapshots[uid].radius+fight.radius;
    const support=[p,...seats];
    for(const w of workers){
      const front=pos(w),length=dist(front,fight);
      if(length<.2 || length>3)continue;
      const dx=(front.x-fight.x)/length,dy=(front.y-fight.y)/length;
      for(const offset of [0,1.25,-1.25]){
        support.push({x:Math.floor(fight.x+dx*(range-.7)-dy*offset)+.5,
          y:Math.floor(fight.y+dy*(range-.7)+dx*offset)+.5});
      }
    }
    const usable=support.filter(q=>dist(q,fight)<=range-.1 && dist(q,fight)>2.5 && screenedFromWolf(q,fight));
    usable.sort((a,b)=>dist(p,a)-dist(p,b));
    seats=usable.concat(seats);
  }
  const radius=ownSnapshots[uid].radius;
  const seat=seats.find(q=>!blocksWorkerLane(q,radius) &&
    (dist(p,q)>.85 || !blocksWorkerLane(p,radius)) &&
    occupied.every(other=>dist(other,q)>=1.1) && safeWallStep(p,q));
  if(!seat)continue;
  S.wallSeats[uid]=seat;
  delete S.orders[uid];
  if(dist(p,seat)>.85)combatOrder('Move',[u],seat);
  else if(u.getCurrentOrderName()!=='Hold Position')combatOrder('Hold Position',[u]);
}
if (assetGuards.has(S.scoutId) || defence.managedWorkers.has(S.scoutId)) S.scoutId=null;
if (S.raiderOpening) {
  runRaiderOpening();
  sevenHandleChat(chat, 'raiders', sevenRaiderReports);
  return;
}

// Completed milestones unlock later phases, while current target counts repair losses.
const phaseNames=['first Barracks','second base','Workshop + second Barracks','third base','three-base production','main attack','mining expansions'];
let advance=false;
if(S.phase<4) advance=opening.phaseComplete();
if(S.phase>=4 && done('Castle').length>=3 && workers.length>=3*C.workersPerMine) S.filledThreeBases=true;
// Once truly capped, staffing up for extra production may require combat losses.
if (S.phase===4) advance=done('Barracks').length>=C.threeBaseBarracks ||
  (supply>=cap && done('Castle').length>=3);
if (S.phase===5) advance=S.firstAttackAt!==undefined || needMiningBase;
if (advance) {
  S.phase++;
  S.phaseHistory.push({phase:S.phase,time:now});
  if(S.phase===4) opening=regularOpening();
}
const targets=opening.buildingTargets();
// A forward Barracks can see the first Raider before the natural finishes.
// Keep the next Archer funded between sightings and through the Castle handoff.
if(S.phase<=2 && now<420 && visible.some(e=>e.type==='Raider' &&
    (bases.some(b=>dist(b,e)<20) || typed('Barracks').some(b=>dist(pos(b),e)<20))))
  S.raiderPressureUntil=now+60;
const raiderPressure=S.phase<=2 && now<S.raiderPressureUntil;
// Convert a favorable opening trade into sustained siege production.
const openingTrade=S.trade?.lastTotals;
if(S.mechLine && S.firstAttackAt!==undefined && now-S.firstAttackAt<180 &&
   openingTrade && openingTrade.killed-openingTrade.lost>=400)S.siegeLead=true;
if(S.mechLine && (S.fortified || S.siegeLead) && done('Castle').length>=3 && done('Barracks').length>=2 &&
   army.filter(u=>u.getTypeName()==='Archer').length>=12){
  targets.Workshop=Math.max(targets.Workshop,done('Castle').length>=4?3:2);
}
if(done('Castle').length>=4 && typed('Forge').length>=2) targets.Barracks=C.fourBaseBarracks;
const openingCastle=bases.find(b=>!b.finished && bases.length===2 && S.phase===1);
trackNaturalPad(S,openingPlan,openingCastle && byID[openingCastle.id],done('Castle').length);
if(openingCastle) S.naturalId=openingCastle.id;
if(S.naturalId && !byID[S.naturalId]) {
  if(bases.length===1) S.retakeNatural=true;
  delete S.naturalId; delete S.naturalHold;
}
if(done('Castle').length>=2) S.retakeNatural=false;
const preparingThird=opening.preparingSiege() && !expansionMission?.covered;
const saveFirstCat=preparingThird && !emergency && army.filter(u=>u.getTypeName()==='Archer').length>=C.archersPerCatapult;
const castleHousing=typed('Castle').filter(b=>b.isUnderConstruction() &&
  b.getValue('buildTicksLeft')<=scope.getTypeFieldValue('house','buildTime')).length*scope.getTypeFieldValue('castle','supplyProvided');
const unfinishedHouses=typed('House').filter(b=>b.isUnderConstruction());
const stalledHouse=b=>now-S.investments[id(b)].workedAt>=C.stalledBuildSeconds*2;
const needsHomeHouse=(capacity-supply<=2 && unfinishedHouses.some(stalledHouse) &&
  !unfinishedHouses.some(b=>!stalledHouse(b) || id(b)===S.fallbackHouse)) ||
  (workerRush && !done('House').length && unfinishedHouses.length>0 &&
    unfinishedHouses.every(b=>abandonedHouses.has(id(b))));
const pendingSupply=(needsHomeHouse?0:unfinishedHouses.length*10)+(S.pending.House?10:0)+castleHousing;
// Keep mining while the first surveyor/builder leaves, and prepare transfers as soon
// as the next Castle is paid for. A Castle takes two worker training cycles to finish.
const incomingMines=bases.filter(b=>coveredCastle(b.id) && !b.finished&&b.mine&&!S.investments[b.id]?.waitingForDefense).length;
const surveyWorker=S.phase===1 && bases.length===1 && !emergency?1:0;
// Remember the preferred mine before a hostile building removes it from the survey list.
if (S.phase===1 && bases.length===1 && !S.proxyOpening) {
  if (!S.openingMine) {
    const scout=builderNear(home,true);
    if (scout) {
      const points=expansionMines.filter(m=>mineAvailable(m) && dist(pos(m),home)>=14).map(pos)
        .sort(compareHomeDistance).slice(0,6);
      const costs=mineRouteCosts(scout,points);
      const rank=p=>costs[p.x+','+p.y]??Infinity;
      S.openingMine=points.filter(p=>Number.isFinite(rank(p)))
        .sort((a,b)=>rank(a)-rank(b)||a.x-b.x||a.y-b.y)[0];
    }
  }
  const denied=S.openingMine && memory.some(e=>buildingDeniesMine(e,S.openingMine));
  const forwardPair=memory.filter(e=>e.type==='Barracks' && dist(e,start)<38).length>=2;
  if (denied || forwardPair || S.blockedNaturalFootprint) S.proxyOpening=true;
}
if (bases.length>1) { S.proxyOpening=false; S.blockedNaturalFootprint=false; }
const holdNatural=defendOutpost || (S.proxyOpening && army.length<8);
const outpost=done('Barracks')[0];
// Never liquidate an expansion to fund a forbidden purchase.
if(earlyWolves && outpost && constructionAllowed('Build Watchtower') && !typed('Watchtower').some(b=>dist(pos(b),pos(outpost))<10)) {
  if(openingCastle && budget<cost('Watchtower') && byID[openingCastle.id].getValue('buildTicksLeft')>400)
    scope.order('Cancel',[byID[openingCastle.id]]);
  ensure('Watchtower',typed('Watchtower').length+1,pos(outpost));
}
if (S.proxyOpening) targets.Barracks=2;
const firstNatural=opening.firstNatural();
const unpaidNatural=S.pending.Castle && bases.length===1 &&
  byID[S.pending.Castle.worker]?.getCurrentOrderName()!=='Build Castle';
if(unpaidNatural) castleReserve=reserved=cost('Castle');
const savingForFirstNatural=!defendOutpost && firstNatural && bases.length===1 && (!S.pending.Castle || unpaidNatural);
const workerTarget=savingForFirstNatural?12:Math.min(C.maxWorkers,Math.max(C.workerPriorityFloor,
  now-S.lastRaid<90 && done('Castle').length===2 ? 32 : 0,
  (safeBases.length+incomingMines)*C.workersPerMine+surveyWorker));
// Cover the next production cycles while a worker travels and builds the House.
const supplyRate=(producer,unit)=>done(producer).length*scope.getTypeFieldValue(unit,'supply')*
  20/Math.max(1,scope.getTypeFieldValue(unit,'buildTime'));
const trainingWorkers=workers.length<workerTarget;
const supplyBuffer=Math.max(3,Math.ceil(C.housingLeadSeconds*(supplyRate('Barracks','archer')+
  supplyRate('Workshop','catapult')+(trainingWorkers?supplyRate('Castle','worker'):0))));
// The second Castle also supplies housing. With room for an Archer and a surveyed
// natural, keep its 350 gold ahead of an early second House.
if(!holdNatural && S.commander?.objective==='expand' && !raided && !emergency && !S.pending.Castle && bases.length<targets.Castle) castleReserve=cost('Castle');
const naturalHousing=!defendOutpost && firstNatural && done('Castle').length===1 && typed('House').length>=1;
if (!typed('House').length || (workerRush && needsHomeHouse) || (!naturalHousing && capacity+pendingSupply<cap && capacity+pendingSupply-supply<supplyBuffer)) ensure('House',typed('House').length+1,needsHomeHouse?home:undefined);
// Two working Barracks can spend every delivery while vision of a Castle footprint
// flickers. Keep the price available during a short, adequately defended survey.
const fundingNatural=C.emergencySecondBarracks && S.phase===1 && typed('Castle').length===1 &&
  !S.pending.Castle && done('Barracks').length>=2 && !emergency &&
  army.filter(u=>u.getTypeName()==='Archer').length>=8 &&
  S.viableExpansion && now-S.viableExpansion.time<55;
if(fundingNatural) reserved=Math.max(reserved,cost('Castle'));
observeRaid(scope,bases,visible,now);
const proxy=bases.find(b=>b.finished && memory.some(e=>['Barracks','Wolves Den','Watchtower'].includes(e.type)&&dist(e,b)<30));
// Optional experimental response. Only observations from this game may unlock it.
if(C.emergencySecondBarracks && S.phase===1 && now<300 &&
   (proxy || earlyDens || bases.some(b=>visible.filter(e=>!e.building&&e.type!=='Worker'&&e.damage>0&&dist(e,b)<30).length>=2))) {
  if(!S.firstRushReport) S.firstRushReport={time:now,reason:proxy?'forward production or tower':earlyDens?'two early Wolves Dens observed':'combat units near Castle'};
  S.rushDefenseUntil=now+45;
}
const rushBarracks=C.emergencySecondBarracks && S.phase===1 && S.rushDefenseUntil>now &&
  done('Barracks').length===1 && typed('Barracks').length<2 && !S.pending.Barracks;
const wolfNatural=S.is2Den && bases.find(b=>b.id===S.naturalId);
const wolfDefense=wolfNatural && (S.phase<=2 || now-S.wolfOpenings[S.is2Den.owner].lastContact<45);
const needWolfBarracks=wolfDefense && typed('Barracks').length<2;
const wolfTowerNeeded=wolfDefense && !typed('Watchtower').some(b=>dist(pos(b),wolfNatural)<14);
const deferWorkshop=raiderPressure || needWolfBarracks || wolfTowerNeeded;
if(typed('Workshop').length)delete S.workshopRetry;
if(S.workshopRetry && !deferWorkshop && targets.Workshop && !S.pending.Workshop){
  if(!ensure('Workshop',1)) reserved=Math.max(reserved,cost('Workshop'));
}
if(wolfTowerNeeded && !S.pending.Watchtower) ensure('Watchtower',typed('Watchtower').length+1,wolfNatural);
if(needWolfBarracks && (!wolfTowerNeeded || S.pending.Watchtower)) ensure('Barracks',2);
const rebuildingForRetake=S.retakeNatural && done('Barracks').length<2;
if(S.proxyOpening || rushBarracks || rebuildingForRetake) ensure('Barracks',2);
// Siege breaks the forward production and covers a delayed expansion.
if (opening.allowEarlyWorkshop && !deferWorkshop && S.proxyOpening && done('Barracks').length>=2 && army.length>=4 &&
    budget>=cost('Workshop')+cost('Archer')) ensure('Workshop',1);
const exposedExpansion=bases.find(b=>!b.finished && bases.length>2 && b.id!==S.naturalId &&
  b.threats.some(e=>e.seen===now&&!e.building&&e.type!=='Worker') &&
  army.some(u=>dist(pos(u),b)<16));
if(raided) S.raids[raided.id]=now;
const bankedDefense=budget>=cost('Castle')+2*cost('Watchtower') ?
  bases.filter(b=>b.finished&&S.raids[b.id]!==undefined&&now-S.raids[b.id]<90)
    .sort((a,b)=>b.threat-a.threat||a.id-b.id)[0] : null;
const fortify=proxy || exposedExpansion || bankedDefense || (raided && raided.threat>Math.max(45,totalPower*0.5+raided.support) ? raided : null);
const towerTarget=fortify===proxy && proxy?2:fortify===bankedDefense && bankedDefense?3:1;
if(fortify && dist(fortify,start)>14 && done('Barracks').length && budget-reserved>=cost('Watchtower')+cost('Archer')+5*typed('Watchtower').length &&
   typed('Watchtower').filter(b=>dist(pos(b),fortify)<14).length<towerTarget) {
  ensure('Watchtower',typed('Watchtower').length+1,fortify);
}
// Buildings already paid for remain pending and don't reserve their price again.
// Under contact the next Barracks helps only after construction. Let idle production
// spend on defenders first, then add capacity when both purchases fit.
const idleBarracks=done('Barracks').filter(b=>!b.getUnitTypeNameInProductionQueAt(1)).length;
const fundDefenders=S.phase>=4 && typed('Barracks').length<targets.Barracks && !S.pending.Barracks &&
  done('Barracks').length>=2 && idleBarracks>0 &&
  bases.some(b=>b.threats.some(e=>!e.building&&e.type!=='Worker'&&now-e.seen<30)) &&
  budget-reserved<cost('Barracks')+idleBarracks*cost('Archer');
if(emergency) {
  if((S.phase>0&&!typed('Barracks').length) || (S.phase>=2&&(typed('Barracks').length<2||S.filledThreeBases)&&!fundDefenders&&budget>=cost('Barracks')+cost('Archer'))) {
    ensure('Barracks',targets.Barracks);
  }
  blocking='emergency defense';
}

// Economy: persistent jobs with a small rebalance; repairs/builds keep exclusive workers.
// Assign one available Worker per damaged, completed building. Keep its assignment
// while it can repair, so another damaged building cannot repeatedly steal it.
const lastRepairs=S.buildingRepairers || {};
const repairers={};
const deposits=S.repairDeposits ||= {};
const damagedBuildings=buildings.filter(b=>!abandonedHouses.has(id(b)) && !b.isUnderConstruction() &&
  b.getCurrentHP()<b.getEffectiveValue('hp')).sort((a,b)=>
    Number(!!lastRepairs[id(b)])-Number(!!lastRepairs[id(a)]) ||
    a.getCurrentHP()/a.getEffectiveValue('hp')-b.getCurrentHP()/b.getEffectiveValue('hp') || byId(a,b));
for(const building of damagedBuildings){
  // Keep the builder and its screen as the only pull during the Castle build.
  if(lightWolfWall && naturalFoundation) break;
  if(scope.getGold()<=0)break;
  const key=id(building),point=pos(building),previous=byID[lastRepairs[key]];
  const continuing=previous && !usedWorkers[id(previous)] &&
    previous.getCurrentOrderName()==='Repair' && previous.getValue('targetUnit')?.id===key;
  const deposit=deposits[key];
  const finishingDrop=previous && deposit?.worker===id(previous) && !usedWorkers[id(previous)] &&
    now-deposit.start<3;
  let worker=continuing||finishingDrop?previous:null;
  // Use a guard already at the tower instead of pulling a distant miner.
  if(!worker && defendOutpost && building.getTypeName()==='Watchtower' && S.towerGuard) {
    worker=workers.filter(w=>S.towerGuard.includes(id(w)) && w.getCurrentHP()>35 &&
      dist(pos(w),point)<4 && !/^Build |Repair/.test(w.getCurrentOrderName()))
      .sort((a,b)=>dist(pos(a),point)-dist(pos(b),point)||byId(a,b))[0];
  }
  if(!worker){
    const available=workers.filter(w=>id(w)!==S.expansionMission?.builder &&
      !defence.managedWorkers.has(id(w)) && w.getCurrentHP()>0);
    while(available.length){
      const best=builderNear(point,false,available);
      if(!best)break;
      const destination=reachableFrom(best,point.x,point.y);
      if(destination && dist(destination,point)<4){worker=best;break;}
      available.splice(available.indexOf(best),1);
    }
  }
  if(!worker)continue;
  const wid=id(worker),homeDrop=bases.find(b=>b.finished && b.mine && dist(pos(worker),b)<4.5);
  const canDeposit=!continuing && worker.getValue('carriedGoldAmount')>0 && homeDrop &&
    (!deposit || now-deposit.start<3) && building.getCurrentHP()>building.getEffectiveValue('hp')*.75;
  if(canDeposit){
    // The engine takes a loaded miner to the nearest completed Castle before its named mine.
    deposits[key]=deposit||{worker:wid,start:now};
    const mine=byID[S.jobMines[wid]] || homeDrop.mine;
    if(worker.getCurrentOrderName()!=='Mine')order('Mine',[worker],{unit:mine},1);
  }else{
    delete deposits[key];
    if(!continuing)order('Repair',[worker],{unit:building},1);
  }
  usedWorkers[id(worker)]=true;
  repairers[key]=id(worker);
}
for(const [target,wid] of Object.entries(lastRepairs)){
  const w=byID[wid];
  if(w && !usedWorkers[wid] && w.getCurrentOrderName()==='Repair' &&
    w.getValue('targetUnit')?.id===Number(target)){
    const site=bases.find(b=>b.id===S.jobs[wid] && b.finished && b.mine);
    if(site)order('Mine',[w],{unit:site.mine},1);
  }
}
for(const key of Object.keys(deposits))if(!repairers[key])delete deposits[key];
S.buildingRepairers=repairers;

for (const b of safeBases) if (b.mine) {
  const castle=byID[b.id];
  if (S['rally'+b.id]!==id(b.mine)) { scope.order('Moveto',[castle],{unit:b.mine}); S['rally'+b.id]=id(b.mine); }
}
workers.forEach(w => {
  const job=S.jobs[id(w)], b=safeBases.find(b=>b.id===job);
  if (b && (!usedWorkers[id(w)] || wallMineReservations[id(w)]) && !Object.values(S.repairs).some(r=>r.worker===id(w))) b.workers++;
});
const {militia,workerDefense}=defendWorkers(openingCastle);
staffNaturalScreen();
holdArcherScreen();
directGuardArchers(militia,defence);
// Rebalance active mines as defence releases Workers. Assigned transfers already
// count at their destination, including miners still travelling there.
for(const site of safeBases) {
  if(site.remote) continue;
  const donors=safeBases.filter(b=>b.id!==site.id && !b.remote && id(b.mine)!==id(site.mine));
  if(donors.length) {
    const health=w=>w.getCurrentHP()/w.getEffectiveValue('hp');
    const miners=workers.filter(w=>w.getCurrentOrderName()==='Mine' && !militia[id(w)] &&
      !usedWorkers[id(w)] && !defence.managedWorkers.has(id(w)) && id(w)!==S.scoutId &&
      !Object.values(S.repairs).some(r=>r.worker===id(w)));
    miners.sort((a,b)=>health(b)-health(a) || dist(pos(a),site)-dist(pos(b),site) || id(a)-id(b));
    while(site.workers<C.workersPerMine) {
      const donor=donors.filter(b=>b.workers>site.workers+1 && miners.some(w=>S.jobs[id(w)]===b.id))
        .sort((a,b)=>b.workers-a.workers || a.id-b.id)[0];
      if(!donor) break;
      const w=miners.find(w=>S.jobs[id(w)]===donor.id);
      order('Mine',[w],{unit:site.mine},4);
      S.jobs[id(w)]=site.id; S.jobMines[id(w)]=id(site.mine);
      donor.workers--; site.workers++;
    }
  }
}
for (const w of workers) {
  if (militia[id(w)]||usedWorkers[id(w)]||Object.values(S.repairs).some(r=>r.worker===id(w))||id(w)===S.scoutId) continue;
  if (/^Build |^Repair$/.test(w.getCurrentOrderName() || '')) continue;
  // Mining runs before construction. Leave the House builder at the wall
  // while saving for its Barracks, without excluding it from builderNear.
  if(openingPlan?.houseBuilder===id(w)&&openingPlan.wall?.Barracks&&
     !workerRush&&!typed('Barracks').length&&done('House').length&&
     dist(pos(w),openingPlan.wall.Barracks)<9&&now<100)continue;
  const danger=visible.filter(e=>e.damage>0&&dist(e,pos(w))<6).sort((a,b)=>dist(a,pos(w))-dist(b,pos(w))||a.id-b.id)[0];
  if (danger && !defence.managedWorkers.has(id(w)) && w.getCurrentHP()<w.getEffectiveValue('hp')*0.65) {
    const retreatMine=safeBases.filter(b=>b.mine).sort((a,b)=>a.threat-b.threat||dist(a,pos(w))-dist(b,pos(w))||a.id-b.id)[0];
    if(retreatMine) {
      order('Mine',[w],{unit:retreatMine.mine},2);
      S.jobs[id(w)]=retreatMine.id; S.jobMines[id(w)]=id(retreatMine.mine); continue;
    }
  }
  // A screen can borrow a Mine order without changing the worker's economic job.
  // goldMine stays the source even while targetUnit points at a drop-off Castle.
  const mining=w.getCurrentOrderName()==='Mine';
  const actualMine=mining?w.getValue('goldMine')?.id:null;
  if(mining && actualMine===S.jobMines[id(w)] && !safeBases.some(b=>b.id===S.jobs[id(w)]) &&
    miningSites.some(b=>b.finished && b.id===S.jobs[id(w)] && b.mine && id(b.mine)===S.jobMines[id(w)])) continue;
  if (!safeBases.length) continue;
  let current=safeBases.find(b=>b.id===S.jobs[id(w)]);
  const vacancies=safeBases.filter(b=>b.workers<C.workersPerMine);
  const pool=vacancies.length && (!current || current.workers>C.workersPerMine) ? vacancies : safeBases;
  const best=pool.slice().sort((a,b)=> (a.workers*8+dist(a,pos(w)))-(b.workers*8+dist(b,pos(w)))||a.id-b.id)[0];
  if (!current || current.workers>C.workersPerMine && best.workers<C.workersPerMine) {
    if(current) current.workers--;
    current=best; current.workers++; S.jobs[id(w)]=current.id;
    order('Mine',[w],{unit:current.mine},4);
  } else if(mining && actualMine!==id(current.mine)) {
    // The cached order may still be the home mine while the screen's direct order is live.
    scope.order('Mine',[w],{unit:current.mine});
  } else if(!mining || S.jobMines[id(w)]!==id(current.mine)) order('Mine',[w],{unit:current.mine},4);
  S.jobMines[id(w)]=id(current.mine);
}
// Mine jobs count miners en route and temporarily pulled militia.
const assigned = {};
for (const w of workers) {
  if (id(w)===S.scoutId || (usedWorkers[id(w)] && !wallMineReservations[id(w)]) || /^Build |^Repair$/.test(w.getCurrentOrderName() || '')) continue;
  const mine=S.jobMines[id(w)];
  assigned[mine]=(assigned[mine] || 0)+1;
}
const deficits=new Map(miningSites.map(b=>[id(b.mine),Math.max(0,C.workersPerMine-(assigned[id(b.mine)] || 0))]));
const missingMiners=Array.from(deficits.values()).reduce((sum,n)=>sum+n,0);
const queued = type => buildings.reduce((n,b) => n+(b.getUnitTypeNameInProductionQueAt(1)===type?1:0),0);
let workerCount=workers.length+queued('Worker');
let archers=army.filter(u=>u.getTypeName()==='Archer').length+queued('Archer');
let cats=army.filter(u=>u.getTypeName()==='Catapult').length+queued('Catapult');
const thirdReady=opening.thirdReady(archers,cats);
const expansionReady=!rebuildingForRetake && !emergency && !raided && !rushBarracks &&
  (thirdReady || startMiningBase);
const trade = S.trade || (S.trade = {});
const tradeLead = counterattackTrade(trade, scope.getUnitGoldTrade?.(), now, raided, C.commander.counterattackWindow);
const homeThreat = emergency || bases.some(b => b.threats.some(e => e.seen === now));
const wasAttacking = S.commander?.objective === 'attack';
const splitEscort=S.mechLine && wasAttacking && expansionMission?.number>=4 &&
  combatSupply>=40 && !emergency && !homeThreat && !raided;
S.commander=selectCommanderObjective(S.commander,{
  expansionMission:splitEscort?null:expansionMission,
  tradeLead, homeThreat,
  expansionReady, castles:done('Castle').length, missingMiners, combatSupply, hardCap:scope.getCurrentSupply()>=cap,
  cap, firstAttackSent:S.firstAttackAt!==undefined,
  workerSupply:workers.length*scope.getTypeFieldValue('worker','supply'),
  cheapestCombatSupply:Math.min(scope.getTypeFieldValue('archer','supply'),scope.getTypeFieldValue('catapult','supply'))
},C.commander);
scope.traceVenibot?.('proposal',S.commander.objective,S.commander.reason);
// After a successful defense, use the probe's contact history to release the
// mobile group while a local detachment continues to cover any visible raid.
const postRaidWindow=S.perimeter?.lastContact && now-S.perimeter.lastContact<90;
if(!wasAttacking && postRaidWindow && tradeLead>=750 && army.length>=20 &&
  done('Castle').length>=3 && !emergency && !expansionMission &&
  !visible.some(e=>!e.building && e.type!=='Worker' && e.damage>0 &&
    bases.some(b=>b.finished && dist(b,e)<12))) {
  S.commander={objective:'attack',reason:'counterattack after perimeter contact',peak:combatSupply};
}
if(S.mechLine && !emergency && !homeThreat && !raided && !expansionMission &&
   done('Castle').length>=2 && combatSupply>=15 && army.some(u=>u.getTypeName()==='Catapult') && !wasAttacking &&
   (S.firstAttackAt===undefined || (combatSupply>=36 && now-S.firstAttackAt>65))){
  S.commander={objective:'attack',reason:'siege timing',peak:combatSupply};
}
if(S.lastRaid && army.length>=24 && done('Castle').length===2 && !emergency &&
   !visible.some(e=>e.damage>0 && bases.some(b=>dist(b,e)<10)))
  S.commander={objective:'attack',reason:'mass after Raider defense',peak:combatSupply};
scope.traceVenibot?.('decision',S.commander.objective,S.commander.reason);
const objective=S.commander.objective;
const attacking=objective==='attack';
if (attacking && !wasAttacking) delete trade.beforeRaid;
// A one-mine army can spend every delivery. After staffing the mine and starting
// the opening units, bank for the next Castle only if its site and builder exist.
const expansionWindow=!holdNatural && !rebuildingForRetake && (savingForFirstNatural || (!emergency && !raided)) && !rushBarracks && !S.pending.Castle &&
  (opening.naturalReady(workerCount,archers,savingForFirstNatural) ||
   thirdReady);
const forgeSlots=supply>=C.secondForgeSupply?2:Number(supply>=C.forgeSupply);
const assignedResearch=new Set();
// An idle Forge at the supply threshold can use gold held for an unplaced Castle.
if(S.economicTech && forgeSlots) scheduleForgeResearch();
if(expansionMission && missionBuilder && (independentNatural || army.some(u=>dist(pos(u),expansionMission)<12)))
  ensure('Castle',expansionMission.number);
else if(expansionWindow || (startMiningBase && !emergency && !rushBarracks)) ensure('Castle',targets.Castle);
// Keep expansion funds across gaps in vision. Purchases above the reserve may proceed.
castleReserve=!holdNatural && objective==='expand' && !S.pending.Castle && (!expansionMission || bases.length<expansionMission.number)?cost('Castle'):0;
if((splitEscort || (startMiningBase && S.fourMineEconomy && !emergency && !rushBarracks)) && !S.pending.Castle) castleReserve=cost('Castle');
reserved=Math.max(reserved,castleReserve);
function research(building,name,order,available=budget-reserved) {
  const facility=done(building).find(b=>!assignedResearch.has(id(b)) && !b.getUnitTypeNameInProductionQueAt(1));
  const level=scope.getUpgradeLevel(name);
  if(!facility || level===null || researching(building,name)) return;
  const upgrade=scope.getCommandFromCommandName(order).upgrade;
  if(level>=upgrade.maxLevel) return;
  const price=upgrade.getValue('cost',scope.player,true);
  if(available<price) { reserved=Math.max(reserved,price); return; }
  scope.order(order,[facility]);
  purchases.push(name+' upgrade');
  assignedResearch.add(id(facility));
  budget-=price;
}
function scheduleForgeResearch() {
  const upgrades=[['Damage','Attack Upgrade']];
  if(forgeSlots) upgrades.push(['Armor','Armor Upgrade']);
  upgrades.sort((a,b)=>scope.getUpgradeLevel(a[0])-scope.getUpgradeLevel(b[0]));
  const active=done('Forge').filter(b=>b.getUnitTypeNameInProductionQueAt(1)).length;
  // Below the threshold only fund the opening Damage level, after unit production.
  const target=forgeSlots || Number(!started('Forge','Damage'));
  let openings=target-active;
  for(const [name,command] of upgrades) {
    if(openings<=0) break;
    const before=assignedResearch.size;
    research('Forge',name,command,forgeSlots?budget:budget-reserved);
    if(assignedResearch.size>before) openings--;
  }
}
function scheduleTech() {
  if(!S.economicTech) return;
  if(!emergency && !rushBarracks && !startMiningBase) {
    if(ensure('Forge',1)) ensure('Armory',1);
  }
  if(!forgeSlots) scheduleForgeResearch();
  if(!started('Armory','Archer Range')) research('Armory','Archer Range','Research Archer Range');
  if(!emergency && !rushBarracks && (forgeSlots===2 || (!startMiningBase && S.fourMineEconomy && done('Castle').length>=4))) ensure('Forge',2);
}
if(forgeSlots && !raiderPressure) scheduleTech();
function train(b,type,command) {
  if (b.isUnderConstruction()||b.getUnitTypeNameInProductionQueAt(1)) return false;
  const price=cost(type), needed=scope.getTypeFieldValue(type.toLowerCase(),'supply');
  // Leave space for launch Catapults while rebuilding a capped Archer army.
  const siegeRoom=!S.launched && S.phase>=4 && cats<C.attackMinCatapults && done('Workshop').length &&
    (type==='Archer' || (type==='Worker' && workerCount>=C.workerPriorityFloor)) ?
    (C.attackMinCatapults-cats)*scope.getTypeFieldValue('catapult','supply') : 0;
  if (budget-reserved<price||supply+needed>Math.min(capacity,cap-siegeRoom)) {
    if(!productionBlock) productionBlock=type+' waiting: '+(budget-reserved<price ?
      Math.max(0,budget-reserved)+'/'+price+' spendable gold.' : 'insufficient free supply after reservations.');
    return false;
  }
  purchases.push(type);
  scope.order(command,[b]); budget-=price; supply+=needed; return true;
}
// Builders and temporarily displaced miners still count toward the three-base economy.
const productionTarget=bases.length===3 ? workerTarget : objective==='grow' ?
  Math.min(C.maxWorkers,Math.max(workerTarget,workers.length+missingMiners)) : workerTarget;
const production={
  Worker() {
    for (const b of done('Castle')) if(coveredCastle(id(b)) && workerCount<productionTarget) {
      const hold=reserved;
      if(fundDefenders) reserved=Math.max(reserved,idleBarracks*cost('Archer'));
      if(workerCount<C.workerPriorityFloor || (expansionWindow && workerCount<workerTarget)) reserved=0;
      reserved=Math.max(reserved,castleReserve);
      // Two Castles spending every 50 gold can starve an idle Barracks forever.
      if(raiderPressure && idleBarracks && workers.length>=5 &&
          capacity-supply>=scope.getTypeFieldValue('archer','supply') && !purchases.includes('Archer'))
        reserved=Math.max(reserved,cost('Archer'));
      if(train(b,'Worker','Train Worker')) workerCount++;
      reserved=hold;
    }
  },
  Catapult() {
    for(const b of done('Workshop')) if(archers>=2 || (cats===0 && S.phase>=3)) {
      if(train(b,'Catapult','Construct Catapult')) cats++;
    }
  },
  Archer() {
    for(const b of done('Barracks')) {
      if(!raiderPressure && savingForFirstNatural && archers>=2 && (!expansionMission || budget<cost('Castle')+cost('Archer'))) break;
      const saving=reserved;
      if(saveFirstCat && !cats) reserved=Math.max(reserved,cost('Catapult'));
      if((raiderPressure && archers<3) || (S.phase===1 && archers<4 && (rushBarracks||raided))) reserved=0;
      if(train(b,'Archer','Train Archer')) archers++;
      reserved=saving;
    }
  }
};
// Staff the new mining line before spending its available supply on reinforcements.
const staffExpansion=postOpening && workerTarget>3*C.workersPerMine && workerCount<workerTarget;
if(staffExpansion) production.Worker();
for(const type of (raiderPressure ? ['Archer','Worker'] : C.commander.priority[objective])) {
  if(type!=='Worker' || !staffExpansion) production[type]();
}
productionFinished=true;
if(secondBarracksRequested)ensure('Barracks',2);
if(!forgeSlots && !raiderPressure) scheduleTech();
if (!emergency && !rushBarracks) {
  for (const type of ['Workshop','Barracks','Castle']) {
    if (typed(type).length>=targets[type] || S.pending[type]) continue;
    if(type==='Workshop' && deferWorkshop) continue;
    if(type==='Barracks' && S.phase>=4 && typed('Barracks').length>=2 && !S.filledThreeBases) { blocking='staffing three mines before additional Barracks'; break; }
    if(type==='Barracks' && fundDefenders) { blocking='filling idle Barracks under threat'; break; }
    if (type==='Castle') {
      if(holdNatural || postOpening || expansionWindow || rebuildingForRetake) break;
      const reason=opening.constructionBlock(workerCount,archers,savingForFirstNatural,preparingThird);
      if(reason) { blocking=reason; break; }
    }
    const submitted=ensure(type,targets[type]);
    if(!submitted && type==='Barracks' && S.phase>=4 && typed('Castle').length<3 &&
       done('Barracks').length>=2 && budget>=cost('Castle') && !S.pending.Castle) continue;
    break;
  }
}
if(fundingNatural && S.pending.Castle) reserved=0;
else if(fundingNatural && blocking.startsWith('no visible')) blocking='saving for recently surveyed second Castle';
// In this alternative to early rush scouting, spend only after this tick's
// production and expansion orders, keeping enough to build the Castle immediately.
if(C.surplusDefenseBarracks && S.phase===1 && typed('Castle').length===1 && !S.pending.Castle &&
   done('Barracks').length===1 && typed('Barracks').length===1 && !S.pending.Barracks &&
   bases.some(b=>b.finished && now-(S.raids[b.id]??-Infinity)<90) &&
   budget>=Math.max(cost('Castle'),reserved)+cost('Barracks')+cost('Archer')) {
  if(ensure('Barracks',2)) S.surplusDefenseTime=now;
}

// Scouting uses one Archer (a worker only before archers exist). It visits free mines
// and enemy starts, turns back on contact, and rejoins after a bounded mission.
if(attacking && army.some(u=>id(u)===S.scoutId)) S.scoutId=null;
let scout=byID[S.scoutId];
// Keep the opening miner on gold through the first two Archer purchases.
// Leave up to the last 100 gold to be delivered while it travels and surveys.
const naturalSurveyReady=!savingForFirstNatural ||
  (workerCount>=12 && archers>=2 && budget>=cost('Castle')-100);
const needsSurvey=bases.length>=4 && !expansionMission && (typed('Castle').length<targets.Castle || (S.economicTech && bases.length===3)) && !S.pending.Castle;
// The survey worker can turn back before reaching a mine. Give spare Archers a
// persistent destination independent of the worker's health or current treasury.
const canSecureMine=needsSurvey && S.phase<=3 && army.length>=8 && !emergency;
const hostileSite=p=>memory.some(e=>e.building && dist(e,p)<16);
if(!canSecureMine) S.secureMine=null;
else if(!S.secureMine || now-S.secureMine.time>60 || (!S.secureMine.empty && hostileSite(S.secureMine))) {
  // A route can be pathable while a mobile enemy keeps turning our escort back.
  // Try a different home-side mine if a full escort mission never reached vision.
  if(S.secureMine && !S.secureMine.empty && now-S.secureMine.time>60 &&
      !(S.surveyedMines[S.secureMine.mine]?.time>=S.secureMine.time)) {
    S.deferredMine={mine:S.secureMine.mine,until:now+65};
  }
  const near=(fixedMines ? homeRank.sorted.map(site=>mines[site.index]) : mines.slice().sort((a,b)=>dist(pos(a),home)-dist(pos(b),home)||byId(a,b)))
    .filter(m=>mineAvailable(m) && !bases.some(b=>dist(b,pos(m))<14) &&
    !hostileSite(pos(m)) && homeSideMine(m)).slice(0,4);
  const origin=army[0],from=reachableFrom(origin,home.x,home.y);
  const routes=[];
  if(from) for(const m of near) {
    const p=pos(m),edge=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
    if(!edge||dist(edge,p)>4) continue;
    const length=scope.getGroundDistance(from.x,from.y,edge.x,edge.y);
    if(length>=0) routes.push({...p,length,mine:id(m)});
  }
  const deferred=route=>Number(S.deferredMine?.until>now && route.mine===S.deferredMine.mine);
  routes.sort((a,b)=>deferred(a)-deferred(b)||a.length-b.length||a.mine-b.mine);
  S.secureMine=routes.length?{...routes[0],time:now}:{time:now,empty:true};
}
const securedGoal=S.secureMine&&!S.secureMine.empty?S.secureMine:null;
if(securedGoal && army.filter(u=>dist(pos(u),securedGoal)<10).length>=2 &&
   !visible.some(e=>e.damage>0 && dist(e,securedGoal)<12)) delete S.unsafeMines[securedGoal.x+','+securedGoal.y];
const accompanied=scout && army.filter(u=>S.assignment[id(u)]==='escort' && dist(pos(u),pos(scout))<8).length>=2;
const maintainingSite=needsSurvey && scout && S.viableExpansion && now-S.viableExpansion.time<6 &&
  dist(pos(scout),S.viableExpansion)<16;
const scoutRetry=needsSurvey?8:C.scoutFrequency;
const scoutFallback=scout?.getTypeName()==='Archer' && scoutCover(scout);
if(S.scoutId&&!scout) { S.scoutId=null; S.nextScout=now+scoutRetry; }
if(scout && ((!maintainingSite && now-S.scoutSince>(needsSurvey?C.expansionScoutDuration:C.scoutDuration))||scout.getCurrentHP()<scout.getEffectiveValue('hp')*0.7||
    visible.some(e=>e.type!=='Worker'&&e.damage>0&&dist(e,pos(scout))<(accompanied?5:C.scoutDangerRadius)))) {
  if(needsSurvey && S.surveyMinePoint && dist(pos(scout),S.surveyMinePoint)<15) S.unsafeMines[S.surveyMine]=now+60;
  if(scout.getTypeName()==='Worker' && safeBases[0]?.mine) order('Mine',[scout],{unit:safeBases[0].mine},2);
  else if(scoutFallback && visible.some(e=>e.type==='Wolf' && dist(e,pos(scout))<C.scoutDangerRadius))returnScout(scout,scoutFallback);
  else move(scout,home);
  S.scoutId=null; scout=null; S.nextScout=now+scoutRetry;
}
if(!S.returningScout && !expansionMission && (bases.length>=4 || typed('Castle').length>=targets.Castle) && (!attacking || needsSurvey)&&!scout&&now>=S.nextScout&&!emergency && naturalSurveyReady && (needsSurvey || (S.phase>=2 && !(now<S.naturalHold?.until)))) {
  const fullHealth = u => u.getCurrentHP() >= u.getEffectiveValue('hp');
  const scoutWorkers = needsSurvey ? workers.filter(fullHealth) : workers;
  const surveyor=needsSurvey&&workers.length>=8?builderNear(home,false,scoutWorkers):null;
  scout=surveyor || (!attacking && army.find(u=>id(u)!==S.armyIntel?.id && !forwardMembers.has(id(u)) && !S.wallSeats[id(u)] && !assetGuards.has(id(u))&&u.getTypeName()==='Archer'&&(needsSurvey ? fullHealth(u) : u.getCurrentHP()>=u.getEffectiveValue('hp')*0.7)&&!String(S.assignment[id(u)]).startsWith('defend:'))) || (!army.length&&workers.length>=9?builderNear(home,false,scoutWorkers):null);
  if(scout) { S.scoutId=id(scout); S.scoutSince=now; S.scoutIndex++; delete S.jobs[id(scout)]; }
  else S.nextScout=now+5;
}
if(scout) {
  const expansionNeeded=needsSurvey;
  const candidates=(expansionNeeded?expansionMines:mines).filter(m=>surveySafe(m)&&mineAvailable(m)&&(!postOpening || !lowMine(m))&&!bases.some(b=>dist(b,pos(m))<14)&&
    !memory.some(e=>(e.building||e.damage>0)&&dist(e,pos(m))<13));
  const points=candidates.map(pos);
  if(securedGoal && !points.some(p=>p.x===securedGoal.x&&p.y===securedGoal.y)) points.push(securedGoal);
  if(!expansionNeeded) points.push(...enemyStarts);
  let explore;
  if(fixedMines && !expansionNeeded && !enemyStarts.length && mapIntel.missing) {
    const eligible=new Set(candidates.map(id));
    explore=mapIntel.explore.find(p=>!S.surveyedMines[p.id] && eligible.has(p.id));
  }
  if(points.length) {
    points.sort(compareHomeDistance);
    if (expansionNeeded) points.splice(6);
    const routeKey=expansionNeeded ? points.map(p=>p.x+','+p.y).join('/') : '';
    if(expansionNeeded && (!S.mineRoutes || S.mineRoutes.key!==routeKey || now-S.mineRoutes.time>30)) {
      S.mineRoutes={time:now,key:routeKey,costs:mineRouteCosts(scout,points)};
    }
    if(expansionNeeded) {
      const rank=p=>S.mineRoutes.costs[p.x+','+p.y]??Infinity;
      points.sort((a,b)=>rank(a)-rank(b)||a.x-b.x||a.y-b.y);
    }
    let target=securedGoal || explore || (expansionNeeded?points[0]:points[S.scoutIndex%points.length]);
    if(!expansionNeeded&&dist(pos(scout),target)<7) { S.scoutIndex++; target=points[S.scoutIndex%points.length]; }
    // At the mine itself a worker can see the mine but lose sight of legal Castle footprints.
    if(expansionNeeded) {
      const mineKey=target.x+','+target.y;
      S.surveyMinePoint={x:target.x,y:target.y};
      if (S.surveyMine!==mineKey) { S.surveyMine=mineKey; S.surveyAngle=0; S.surveyChange=now; }
      if(blocking==='saving '+cost('Castle')+' gold for Castle') S.surveyChange=now;
      if(now-S.surveyChange>10) { S.surveyAngle++; S.surveyChange=now; }
      const angle=Math.atan2(home.y-target.y,home.x-target.x)+S.surveyAngle*Math.PI/4;
      target={x:target.x+7*directionCos(angle),y:target.y+7*directionSin(angle)};
      // Keep surveying the same footprint as movement changes which corners are visible.
      if(S.footprintSurvey?.mine!==mineKey || maintainingSite) S.footprintSurvey=null;
      if(!maintainingSite && !S.footprintSurvey && castleSurvey?.mine===mineKey)
        S.footprintSurvey={...castleSurvey,since:now};
      if(S.footprintSurvey) {
        const {x,y,size}=S.footprintSurvey;
        const hidden=[[x,y],[x+size-1,y],[x,y+size-1],[x+size-1,y+size-1]].filter(([cx,cy])=>!scope.canSeeField(cx,cy));
        if(hidden.length && now-S.footprintSurvey.since<10 && !S.footprintSurvey.tile) {
          const middle={x:hidden.reduce((v,c)=>v+c[0],0)/hidden.length,y:hidden.reduce((v,c)=>v+c[1],0)/hidden.length};
          S.footprintSurvey.tile=mineSurveyTile(scout,middle,S.surveyMinePoint);
        }
        if(!hidden.length || now-S.footprintSurvey.since>=10 || !S.footprintSurvey.tile) {
          S.surveySkip={x,y,until:now+20}; S.footprintSurvey=null;
        }
      }
      target=S.footprintSurvey?.tile || mineSurveyTile(scout,target,S.surveyMinePoint) ||
        mineSurveyTile(scout,S.surveyMinePoint,S.surveyMinePoint);
      if(target) S.escortPoint={x:target.x,y:target.y,time:now};
    }
    const cover=scout.getTypeName()==='Archer' && (scoutFallback || scoutCover(scout));
    if(target && cover && wolfCutsOffScout(scout,maintainingSite?S.viableExpansion:target,cover)){
      returnScout(scout,cover);
      scout=null; S.nextScout=now+scoutRetry;
    } else if(maintainingSite && dist(pos(scout),S.viableExpansion)<6) order('Stop',[scout],null,5);
    else if(maintainingSite) move(scout,S.viableExpansion);
    else if(expansionNeeded && target) order('Move',[scout],target,3);
    else if(target) move(scout,target);
  }
}

scoutQuietFront();
// Squads retain members and objectives. Threat-weighted greedy assignment shortlists
// defense; only the two most important local engagements receive simulation budgets.
const naturalSite=bases.find(b=>b.id===S.naturalId);
const fundedSite=S.phase===1 && (S.pending.Castle || (budget>=200 && now-S.viableExpansion?.time<6 && S.viableExpansion));
if(!rebuildingForRetake && (openingCastle || fundedSite)) {
  const site=openingCastle || fundedSite;
  S.naturalHold={x:site.x,y:site.y,until:now+20};
} else if(naturalSite && S.naturalHold && now<S.naturalHold.until && naturalSite.threats.some(e=>e.seen===now && dist(e,naturalSite)<15)) {
  S.naturalHold.until=now+20;
}
const commitNatural=!independentNatural && !attacking && S.naturalHold && now<S.naturalHold.until && !rebuildingForRetake;
if(commitNatural && army.some(u=>id(u)===S.scoutId)) { S.scoutId=null; S.nextScout=now+10; }
// A perimeter Archer belongs to its local group. Recall it on contact and
// let the combat allocator take priority as soon as it rejoins the line.
function perimeterProbe() {
  const state=S.perimeter || (S.perimeter={next:0,losses:0,contacts:0,sorties:0});
  const unit=byID[state.unit];
  const sites=bases.filter(b=>b.finished && b.mine);
  if(state.unit!=null && !unit) {
    state.losses++;
    state.next=now+90;
    state.unit=null;
  }
  if(unit) {
    const site=sites.find(b=>b.id===state.base);
    const close=visible.some(e=>e.damage>0 && dist(e,pos(unit))<Math.max(12,e.range+6));
    if(close && !state.returning) {state.contacts++;state.lastContact=now;}
    if(close || attacking || !site || unit.getCurrentHP()<unit.getEffectiveValue('hp')*.8) state.returning=true;
    if(assetGuards.has(id(unit)) || S.scoutId===id(unit) || (state.returning && dist(pos(unit),site||home)<7)) {
      state.unit=null;
      state.next=now+20;
      return null;
    }
    move(unit,state.returning ? site||home : state.point);
    return id(unit);
  }
  if(attacking || sites.length<3 || now<state.next || state.losses>=2) return null;
  state.next=now+5;
  const enemy=enemyStarts[0];
  if(!enemy) return null;
  const archers=army.filter(u=>u.getTypeName()==='Archer' && !assetGuards.has(id(u)) && !S.wallSeats[id(u)] && id(u)!==S.scoutId);
  for(const site of sites.sort((a,b)=>dist(a,enemy)-dist(b,enemy)||a.id-b.id)) {
    const nearby=archers.filter(u=>dist(pos(u),site)<14);
    if(nearby.length<10 || visible.some(e=>e.damage>0 && dist(e,site)<23)) continue;
    const bearing=Math.atan2(enemy.y-site.y,enemy.x-site.x);
    for(const offset of [0,0.5,-0.5,1,-1]) {
      const point={x:Math.round(site.x+16*directionCos(bearing+offset)),y:Math.round(site.y+16*directionSin(bearing+offset))};
      if(point.x<1 || point.y<1 || point.x>=mapIntel.width-1 || point.y>=mapIntel.height-1 || !scope.positionIsPathable(point.x,point.y)) continue;
      const scout=nearby.filter(u=>u.getCurrentHP()>=u.getEffectiveValue('hp')).sort((a,b)=>dist(pos(a),point)-dist(pos(b),point)||byId(a,b))[0];
      if(!scout || !onWalkableField(scout)) continue;
      const length=scope.getGroundDistance(Math.ceil(scout.getX()),Math.ceil(scout.getY()),point.x,point.y);
      if(!(length>0 && length<=22) || memory.some(e=>e.damage>0 && now-e.seen<15 && dist(e,point)<12)) continue;
      Object.assign(state,{unit:id(scout),base:site.id,point,returning:false,sorties:state.sorties+1});
      move(scout,point);
      return id(scout);
    }
  }
  return null;
}
const perimeterId=perimeterProbe();
const readyArmy=army.filter(u=>id(u)!==S.armyIntel?.id && !forwardMembers.has(id(u)) && id(u)!==perimeterId && !S.wallSeats[id(u)] && id(u)!==S.scoutId && !assetGuards.has(id(u)));
const threats=bases.filter(b=>(!expansionMission || independentNatural) && !attacking && !commitNatural && b.defenseDemand>12).sort((a,b)=>b.defenseDemand-a.defenseDemand||a.id-b.id);
const desired={};
for (const [contact,plan] of Object.entries(S.assetDefence)) {
  for (const guard of plan.guards) desired[guard]='asset-defence:'+contact;
}
let available=readyArmy.slice();
// Suspend distant army missions when the measured time to assemble a
// power-matched group is longer than the raid's time to reach the miners.
function lateRaidRecall() {
  const sites=bases.filter(b=>b.finished && b.mine);
  if(sites.length<3 || army.length<14) return null;
  let worst=null;
  for(const base of sites) {
    const miners=workers.filter(w=>dist(pos(w),base)<13);
    if(miners.length<4) continue;
    const enemies=visible.filter(e=>!e.building && e.type!=='Worker' && !e.flying && e.damage>0 &&
      dist(e,base)<29 && !sites.some(b=>dist(b,e)<dist(base,e)));
    if(enemies.length<6) continue;
    const power=enemies.reduce((sum,e)=>sum+P.power(e),0);
    const enemyETA=Math.max(0,Math.min(...enemies.map(e=>Math.min(...miners.map(w=>P.edge(e,ownSnapshots[id(w)])-e.range))/Math.max(.1,e.speed))));
    const candidates=army.map(u=>ownSnapshots[id(u)]).filter(a=>a.ground)
      .map(a=>({a,eta:Math.max(0,dist(a,base)-a.range-5)/Math.max(.1,a.speed)}))
      .sort((a,b)=>a.eta-b.eta||a.a.id-b.a.id);
    let cover=base.support,readyAt=Infinity;
    for(const {a,eta} of candidates) {
      cover+=P.power(a);
      if(cover>=power*1.3) {readyAt=eta;break;}
    }
    if(readyAt<=enemyETA+2) continue;
    if(!worst || power>worst.power) worst={base:base.id,power,time:now};
  }
  if(worst) S.lateRaid=worst;
  const warning=S.lateRaid;
  if(!warning || now-warning.time>=17) return null;
  const site=sites.find(b=>b.id===warning.base);
  if(!site) return null;
  const team=available.filter(u=>!visible.some(e=>e.damage>0 && dist(e,site)>29 &&
    P.edge(ownSnapshots[id(u)],e)<=Math.max(ownSnapshots[id(u)].range,e.range)))
    .sort((a,b)=>dist(pos(a),site)/ownSnapshots[id(a)].speed-dist(pos(b),site)/ownSnapshots[id(b)].speed||byId(a,b));
  const ids=[];
  let power=site.support+army.filter(u=>assetGuards.has(id(u)) && dist(pos(u),site)<14)
    .reduce((s,u)=>s+P.power(ownSnapshots[id(u)]),0);
  for(const u of team) {
    if(power>=warning.power*1.45) break;
    power+=P.power(ownSnapshots[id(u)]);
    ids.push(id(u));
  }
  return ids.length ? {time:now,base:site.id,units:ids,hold:[]} : null;
}
// Escalate to arrival-time defense when a raid has demonstrated that it can
// kill miners in quick succession. A single lost surveyor is not a mine raid.
function observedFastMiningLoss() {
  if(S.fastMiningLoss) return true;
  const sites=bases.filter(b=>b.finished && b.mine);
  if(sites.length<3 || army.length<10) return false;
  const last=S.recentMinerDeath || (S.recentMinerDeath={});
  for(const [wid,site] of Object.entries(S.exposedMiners || {})) {
    if(byID[wid]) continue;
    if(now-last[site]<=10) {S.fastMiningLoss={site:Number(site),time:now};return true;}
    last[site]=now;
  }
  const exposed=S.exposedMiners={};
  // The home and nearest mining expansion already use dedicated defense.
  const outer=sites.slice().sort((a,b)=>dist(a,home)-dist(b,home)||a.id-b.id).slice(2);
  const raids=outer.filter(b=>visible.some(e=>!e.building && e.type!=='Worker' && e.damage>0 && dist(e,b)<22));
  for(const w of workers) {
    const site=raids.slice().sort((a,b)=>dist(pos(w),a)-dist(pos(w),b)||a.id-b.id)[0];
    if(site && dist(pos(w),site)<13) exposed[id(w)]=site.id;
  }
  return false;
}
const relief=S.relief=(observedFastMiningLoss() && lateRaidRecall()) || forecastBaseRelief(available);
const reliefBase=relief && bases.find(b=>b.id===relief.base);
if(relief?.units.length && reliefBase) {
  for(const u of available) if(relief.units.includes(id(u)) || relief.hold.includes(id(u))) desired[id(u)]='relief';
  available=available.filter(u=>desired[id(u)]!=='relief');
  S.squads.relief={state:'defend',since:relief.time,objective:{x:reliefBase.x,y:reliefBase.y}};
}
for(const b of threats) {
  const name='defend:'+b.id;
  let need=Math.max(0,b.defenseDemand*C.defenseMargin-b.support), assigned=0;
  const candidates=available.slice().sort((a,c)=> {
    const score=u=>dist(pos(u),b)/(ownSnapshots[id(u)].speed||1) - (S.assignment[id(u)]===name?C.assignmentSeconds:0);
    return score(a)-score(c)||id(a)-id(c);
  });
  for(const u of candidates) {
    if(assigned>=need) break;
    desired[id(u)]=name; assigned+=P.power(ownSnapshots[id(u)]);
    available=available.filter(v=>id(v)!==id(u));
  }
  S.squads[name]=S.squads[name]||{state:'defend',since:now};
  S.squads[name].objective={x:b.x,y:b.y};
}
// Clear hostile production on our side of the map with a limited defensive detachment.
// Once a location is visibly cleared, its building disappears from copied memory.
const forwardProduction=!attacking && !emergency && memory.filter(e=>
  ['Barracks','Wolves Den'].includes(e.type) && now-e.seen<90 &&
  bases.some(b=>b.finished && dist(b,e)<27 && enemyStarts.every(p=>dist(p,e)>dist(b,e)+8)) &&
  !memory.some(t=>t.building&&t.damage>0&&dist(e,t)<10))
  .sort((a,b)=>dist(a,home)-dist(b,home)||a.id-b.id)[0];
const counterTarget=available.length>=8 && forwardProduction || opening.pressureTarget?.(available);
if(!expansionMission && !commitNatural && counterTarget) {
  const team=available.filter(u=>u.getTypeName()==='Archer').sort((a,b)=>
    (S.assignment[id(a)]==='counter'?-1:0)-(S.assignment[id(b)]==='counter'?-1:0)||
    dist(pos(a),counterTarget)-dist(pos(b),counterTarget)||id(a)-id(b))
    .slice(0,forwardProduction ? Math.min(10,Math.floor(available.length/2)) : available.length);
  for(const u of team) desired[id(u)]='counter';
  available=available.filter(u=>desired[id(u)]!=='counter');
  S.squads.counter=S.squads.counter||{state:'counter',since:now};
  S.squads.counter.objective={x:counterTarget.x,y:counterTarget.y};
}
const unfinishedBase=bases.find(b=>!b.finished);
if(independentNatural && missionBuilder && bases.length<expansionMission.number && !S.pending.Castle) {
  const site=S.viableExpansion;
  let goal=site && site.time===now ? site : expansionMission;
  if(goal===expansionMission){
    const pad=openingPlan?.mine===expansionMission.mine && openingPlan.castle;
    if(pad) goal={x:pad.x+1,y:pad.y+1};
    else if(dist(pos(missionBuilder),expansionMission)<5 || expansionMission.surveySince!==undefined){
      expansionMission.surveySince??=now;
      const angle=Math.atan2(home.y-goal.y,home.x-goal.x)+Math.floor((now-expansionMission.surveySince)/5)*Math.PI/4;
      goal={x:goal.x+7*directionCos(angle),y:goal.y+7*directionSin(angle)};
    }
  }
  if(dist(pos(missionBuilder),goal)>3) move(missionBuilder,goal);
}
const escortPoint=independentNatural ? null : expansionMission || (commitNatural ? S.naturalHold : unfinishedBase || securedGoal || (needsSurvey && S.escortPoint && now-S.escortPoint.time<16 && budget>=200 ? S.escortPoint : null));
// Keep a fighting group at the exposed mine when the expansion escort
// crosses to the other side of the economy.
const producing=bases.filter(b=>b.finished && b.mine);
const recentRaid=producing.map(base=>{
  const enemies=memory.filter(e=>!e.building && e.type!=='Worker' && e.damage>0 &&
    !e.lastPositionCleared && now-e.seen<12 && dist(e,base)<30 &&
    !producing.some(other=>dist(e,other)<dist(e,base)));
  return {base,power:enemies.reduce((sum,e)=>sum+observedPower(e),0),count:enemies.length};
}).filter(r=>r.count>=3).sort((a,b)=>b.power-a.power||a.base.id-b.base.id)[0];
const isolatedMine=!attacking && escortPoint && producing.filter(b=>dist(b,escortPoint)>25)
  .sort((a,b)=>dist(a,enemyStarts[0]||home)-dist(b,enemyStarts[0]||home)||a.id-b.id)[0];
const protectedMine=recentRaid?.base || isolatedMine;
if(protectedMine && producing.length>=3 && readyArmy.length>=15) {
  let count=Math.ceil(readyArmy.length*.5);
  if(recentRaid) {
    const powerPerUnit=totalPower/army.length;
    count=Math.min(available.length,Math.ceil(Math.max(0,recentRaid.power*1.35-protectedMine.support)/powerPerUnit));
  }
  const guards=available.slice().sort((a,b)=>dist(pos(a),protectedMine)-dist(pos(b),protectedMine)||byId(a,b)).slice(0,count);
  for(const u of guards) desired[id(u)]='mine-guard';
  available=available.filter(u=>desired[id(u)]!=='mine-guard');
  S.squads['mine-guard']={state:'defend',since:now,objective:{x:protectedMine.x,y:protectedMine.y}};
}
if((!attacking || splitEscort) && escortPoint && (expansionMission || commitNatural || (S.phase<=3 && available.length>=4 && (!raided || (securedGoal && available.length>=8))))) {
  const escortCount=Math.min(splitEscort?3:securedGoal?12:7,Math.floor(available.length/2));
  const escorts=(!splitEscort && expansionMission) || commitNatural ? available.slice() : available.filter(u=>u.getTypeName()==='Archer').sort((a,b)=>
    (S.assignment[id(a)]==='escort'?-1:0)-(S.assignment[id(b)]==='escort'?-1:0)||
    dist(pos(a),escortPoint)-dist(pos(b),escortPoint)||id(a)-id(b)).slice(0,escortCount);
  for(const u of escorts) desired[id(u)]='escort';
  available=available.filter(u=>desired[id(u)]!=='escort');
  S.squads.escort=S.squads.escort||{state:'escort',since:now};
  S.squads.escort.objective={x:escortPoint.x,y:escortPoint.y};
  if(expansionMission && missionBuilder && !S.pending.Castle && !unfinishedBase && escorts.length) {
    const lead=escorts.slice().sort((a,b)=>dist(pos(a),escortPoint)-dist(pos(b),escortPoint))[0];
    const point=expansionMission.archerSurvey ? expansionMission.waypoint : dist(pos(lead),escortPoint)<9 ? escortPoint : pos(lead);
    if(point && dist(pos(missionBuilder),point)>3) move(missionBuilder,point);
  }
}
patrolAirRaid(available,u=>u.getTypeName()==='Archer' && !S.flight?.has(id(u)),(u,site,name)=>{
  desired[id(u)]=name;
  available=available.filter(other=>other!==u);
  S.squads[name]={state:'defend',since:now,objective:{x:site.x,y:site.y}};
});
const reserveCount=!attacking && readyArmy.length>=C.reserveMinArmy?Math.floor(readyArmy.length*C.reserveFraction):0;
available.sort((a,b)=>Number(a.getTypeName()==='Catapult')-Number(b.getTypeName()==='Catapult')||
  (S.assignment[id(a)]==='reserve'?-1:0)-(S.assignment[id(b)]==='reserve'?-1:0)||id(a)-id(b));
available.forEach((u,i)=>{desired[id(u)]=i<reserveCount?'reserve':'main';});
S.assignment=desired;
const finishedBases=bases.filter(b=>b.finished);
let front=finishedBases.slice().sort((a,b)=>dist(b,enemyStarts[0]||home)-dist(a,enemyStarts[0]||home)||a.id-b.id).pop()||home;
const defendNetwork=!attacking && finishedBases.length>=4;
if(defendNetwork) {
  // Local guards claim contacts before squads are assigned. Their claim does
  // not mean a mining base is safe enough for the main army to leave.
  let threatened=null,mostPressure=0;
  for(const base of finishedBases) {
    const pressure=base.threats.reduce((sum,e)=>sum+
      (e.seen===now && nearestThreatBase[e.id]===base ? observedPower(e) : 0),0)-base.support;
    if(pressure>mostPressure) {threatened=base;mostPressure=pressure;}
  }
  const travel=b=>finishedBases.reduce((sum,other)=>sum+dist(b,other),0);
  front=threatened || finishedBases.slice().sort((a,b)=>travel(a)-travel(b)||a.id-b.id)[0];
}
let rally=front;
if(readyArmy.length && crowdsRamp(Math.floor(front.x)-4,Math.floor(front.y)-4,9)) {
  // Leave enough open ground for the six-tile gathering radius beyond the ramp.
  if(!S.openRally || S.openRally.base!==front.id || now-S.openRally.time>=15) {
    const origin=reachableFrom(readyArmy[0],front.x,front.y);
    const toward=enemyStarts[0]||front;
    const bearing=Math.atan2(toward.y-front.y,toward.x-front.x);
    S.openRally={base:front.id,time:now};
    if(origin && dist(origin,front)<5) for(const turn of [0,1,-1,2,-2,3,-3,4]) {
      const angle=bearing+turn*Math.PI/4;
      const p={x:Math.round(front.x+9*directionCos(angle)),y:Math.round(front.y+9*directionSin(angle))};
      if(p.x<7||p.y<7||p.x>mapIntel.width-7||p.y>mapIntel.height-7||
        !scope.canSeeField(p.x,p.y)||!scope.positionIsPathable(p.x,p.y)||
        crowdsRamp(p.x-4,p.y-4,9)||!scope.isReachable(origin.x,origin.y,p.x,p.y)) continue;
      const length=scope.getGroundDistance(origin.x,origin.y,p.x,p.y);
      if(length>0&&length<=20) { S.openRally.point=p; break; }
    }
  }
  rally=S.openRally.point||front;
}
const outer=finishedBases[3];
let push=S.forwardPush;
const baseInDanger=outer && finishedBases.some(b=>b.id!==outer.id && b.defenseDemand>b.support+totalPower*0.35);
if(push && (outer?.id!==push.base || baseInDanger)) push=S.forwardPush=null;
const travelers=available.filter(u=>desired[id(u)]==='main');
if(push && now>push.until) {
  const review=S.pushReview=reassessForwardPush(travelers,push,rally);
  if(review.continue) {
    push.until=now+90;
    push.reviewed=true;
  } else {
    push=S.forwardPush=null;
    S.nextPushCheck=now+3;
    if(attacking) S.commander.advancing=false;
  }
}
if(push?.reviewed && attacking) S.commander.advancing=true;
if(!push && !attacking && outer && !expansionMission && !baseInDanger && now>=(S.nextPushCheck||0)) {
  S.nextPushCheck=now+3;
  const assessment=compareForwardPush(travelers,rally,outer);
  if(assessment) {
    S.forwardAssessment=assessment;
    if(assessment.choice==='push') {
      push=S.forwardPush={...assessment,index:0,until:now+90};
      S.squads.main={state:'attack',since:now};
    }
  }
}
if(push) {
  const point=push.route[push.index];
  if(travelers.length<8) push=S.forwardPush=null;
  else if(travelers.filter(u=>dist(pos(u),point)<12).length>=travelers.length/2) {
    if(push.index+1<push.route.length) push.index++;
    else push=S.forwardPush=null;
  }
}
function workshopExit(workshop,goal) {
  const center=pos(workshop),key=id(workshop);
  const exits=S.siegeExits || (S.siegeExits={});
  const state=exits[key] || (exits[key]={check:0,atWorkshop:{}});
  if(state.fielded) return state.point;
  // A single failed path to a busy mine is not evidence of a bad spawn
  // side once this Workshop has actually delivered siege into the field.
  for(const u of army) {
    if(u.getTypeName()!=='Catapult') continue;
    const distance=dist(pos(u),center);
    if(distance<6) state.atWorkshop[id(u)]=true;
    if(distance>=10 && state.atWorkshop[id(u)]) state.fielded=true;
  }
  if(state.fielded) return state.point;
  if(now<state.check) return state.point;
  state.check=now+5;
  const nearby=army.filter(u=>u.getTypeName()==='Catapult' && dist(pos(u),center)<6);
  const destination=bases.filter(b=>b.finished && dist(b,center)>12)
    .sort((a,b)=>dist(a,goal)-dist(b,goal)||a.id-b.id)[0];
  if(!nearby.length || !destination) return state.point;
  // Test walkable ground beside the base, not the occupied Castle tile.
  const sample=workers.filter(w=>onWalkableField(w) && dist(pos(w),destination)<10)
    .sort((a,b)=>dist(pos(a),destination)-dist(pos(b),destination)||byId(a,b))[0];
  if(!sample) return state.point;
  const target=pos(sample);
  const walk=p=>scope.getGroundDistanceForType(Math.ceil(p.x),Math.ceil(p.y),Math.ceil(target.x),Math.ceil(target.y),'catapult');
  const usable=p=>walk(p)>=dist(p,target)-3;
  const stuck=nearby.some(u=>!usable(pos(u)));
  if(!stuck) return state.point;
  const toward=Math.atan2(target.y-center.y,target.x-center.x);
  for(const offset of [0,.5,-.5,1,-1,1.5,-1.5,2,-2,2.5,-2.5,Math.PI]){
    const angle=toward+offset;
    const dx=directionCos(angle),dy=directionSin(angle);
    const scale=(workshop.getFieldValue('size')/2+1)/Math.max(Math.abs(dx),Math.abs(dy));
    const p={x:Math.round(center.x+dx*scale),y:Math.round(center.y+dy*scale)};
    if(![0,1].every(ix=>[0,1].every(iy=>scope.positionIsPathable(p.x+ix,p.y+iy))) || !usable(p))continue;
    state.point=p;
    return p;
  }
  return state.point;
}
const militaryRally=commitNatural?S.naturalHold:rally;
const rallyOrigin=readyArmy.find(onWalkableField)||workers.find(onWalkableField);
if(rallyOrigin && !S.groupedScout.forward) for(const b of done('Barracks').concat(done('Workshop'))) {
  const key='militaryRally'+id(b);
  // The rally selects which side a trained unit appears on. Keep this
  // Barracks pointed into the pocket even while Wolves are at the wall.
  const covered=b===wallBarracks && !!wall;
  const point=covered ? wall.pocket :{x:Math.floor(militaryRally.x),y:Math.floor(militaryRally.y)};
  if(b.getTypeName()==='Workshop') {
    // A Catapult can fit in a pocket beside production which has no exit
    // wide enough to join its squad. The building rally chooses its spawn side.
    const exit=workshopExit(b,point);
    if(exit) {point.x=exit.x;point.y=exit.y;}
  }
  if(S[key]?.x===point.x && S[key]?.y===point.y) continue;
  const dest=covered ? point : reachableFrom(rallyOrigin,point.x,point.y);
  if(dest && dist(dest,point)<7) { combatOrder('Move',[b],dest); S[key]=point; }
}
S.squads.main=S.squads.main||{state:'gather',since:now};
S.squads.reserve=S.squads.reserve||{state:'gather',since:now};
S.squads.reserve.objective={x:rally.x,y:rally.y};
const mainMembers=readyArmy.filter(u=>desired[id(u)]==='main');
// Units in the same ground area share a path to the same walkable rally approach.
const rallyAreas=new Map();
const reachableMain=mainMembers.filter(u=>{
  const area=scope.getAreaCode(Math.ceil(u.getX()),Math.ceil(u.getY()));
  if(area<0) return false;
  if(!rallyAreas.has(area)) {
    const approach=reachableFrom(u,rally.x,rally.y);
    rallyAreas.set(area,!!approach && dist(approach,rally)<7);
  }
  return rallyAreas.get(area);
});
const gathered=reachableMain.filter(u=>dist(pos(u),rally)<15).length;
const gather=gathered/Math.max(1,reachableMain.length);
if(attacking && (gather>=C.gatherFraction || (S.commander.reason==='siege timing' && gather>=.45))) S.commander.advancing=true;
S.launched=!!push || (attacking && S.commander.advancing);
if(S.launched && S.firstAttackAt===undefined) S.firstAttackAt=now;
S.regroup=!push && attacking && !S.commander.advancing;
let enemyTarget=memory.filter(e=>e.building).sort((a,b)=>dist(a,front)-dist(b,front)||a.id-b.id)[0];
if(!enemyTarget && S.launched && mainMembers.length) {
  // After clearing a start location, look for expansions before sweeping the remaining map.
  const origin=enemyStarts[0]||home;
  const sites=fixedMines ? mapIntel.search : enemyStarts.concat(mines.map(pos).sort((a,b)=>dist(a,origin)-dist(b,origin)||a.x-b.x||a.y-b.y));
  const {cols,rows}=mapIntel;
  const total=sites.length+cols*rows;
  if(!S.search) S.search={index:0,since:now};
  for(let attempt=0;attempt<8;attempt++) {
    const i=S.search.index, cell=i-sites.length, row=Math.floor(cell/cols);
    const col=row%2 ? cols-1-(cell%cols) : cell%cols;
    const p=i<sites.length ? sites[i] : {x:Math.min(mapIntel.width-2,5+10*col),y:Math.min(mapIntel.height-2,5+10*row)};
    if(!scope.canSeeField(p.x,p.y) && now-S.search.since<65) { enemyTarget=p; break; }
    S.search.index=(i+1)%total; S.search.since=now;
  }
}
enemyTarget=push?.route[push.index]||enemyTarget||enemyStarts[0]||home;
const main=S.squads.main;
if(main.state!=='retreat'||(now-main.since>C.retreatSeconds&&!visible.some(e=>e.damage>0&&mainMembers.some(u=>dist(e,pos(u))<19)))) main.state=S.launched&&!S.regroup?'attack':'gather';
let mainGather=rally;
if (!attacking && !defendNetwork && main.state==='gather' && front.id===S.startingCastleId) {
  const alternatives=bases.filter(b=>b.finished && b.id!==S.startingCastleId);
  alternatives.sort((a,b)=>dist(a,enemyStarts[0]||home)-dist(b,enemyStarts[0]||home)||b.id-a.id);
  mainGather=alternatives[0]||rally;
}
main.objective=main.state==='attack'?{x:enemyTarget.x,y:enemyTarget.y}:{x:mainGather.x,y:mainGather.y};
let predictionBudget=C.maxPredictionsPerUpdate;
const activeNames=threats.map(b=>'defend:'+b.id).concat(['relief','counter','mine-guard','escort','main','reserve'].filter(n=>S.squads[n]));
for(const name of activeNames) {
  const squad=S.squads[name], members=readyArmy.filter(u=>desired[id(u)]===name);
  squad.members=members.map(id);
  if(!members.length) continue;
  // Anchor a marching wave on an actual unit in its largest local group.
  // A mean position can land between two separated groups or across a ramp.
  const advancingWave=name==='main' && S.launched && members.length>=8;
  let center=scope.getCenterOfUnits(members);
  if(advancingWave) {
    let bestCount=0,bestDistance=Infinity;
    const positions=members.map(u=>ownSnapshots[id(u)]);
    for(const anchor of positions) {
      let count=0,total=0;
      for(const other of positions) {
        const distance=dist(anchor,other);
        if(distance<=10) {count++;total+=distance;}
      }
      if(count>bestCount || (count===bestCount && total<bestDistance)) {
        center=anchor;bestCount=count;bestDistance=total;
      }
    }
  }
  const support=name==='escort' && commitNatural ? S.naturalHold : bases.filter(b=>b.finished).sort((a,b)=>dist(a,center)-dist(b,center)||a.id-b.id)[0]||home;
  squad.support={x:support.x,y:support.y};
  const localEnemy=visible.filter(e=>dist(e,center)<19);
  const defensiveState=name==='reserve'?'gather':name==='escort'||name==='counter'?name:'defend';
  let localOwn=observations.filter(u=>(members.some(m=>id(m)===u.id)||militia[u.id]||u.building)&&dist(u,center)<19);
  const attackers=localEnemy.filter(e=>e.damage>0);
  const naturalEscort=name==='escort' && commitNatural;
  const screenMinimum=naturalEscort?2:4;
  const workerScreen=(naturalEscort || name.startsWith('defend:')) &&
    members.filter(u=>u.getTypeName()==='Archer').length>=screenMinimum &&
    localOwn.filter(u=>militia[u.id]&&dist(u,center)<(naturalEscort?7:13)).length>=screenMinimum &&
    attackers.some(e=>e.type==='Wolf') && attackers.every(e=>e.type==='Wolf'||e.type==='Worker');
  squad.workerScreen=workerScreen;
  if(workerScreen && squad.state==='retreat') squad.state=defensiveState;
  if(name!=='main'&&squad.state==='retreat'&&now-squad.since>C.retreatSeconds&&!localEnemy.some(e=>e.damage>0)) {
    squad.state=defensiveState;
  }
  if(localEnemy.some(e=>e.damage>0)&&predictionBudget>0&&now>=(S.nextPrediction[name]||0)) {
    predictionBudget--; S.stats.predictionCalls++;
    // Height changes / blocked samples imply chokepoints the flat model cannot handle.
    const terrainSafe=P.contactTerrainSafe(scope,center,localEnemy);
    const terrain=localEnemy.some(e=>e.type==='Wolf') ? P.groundSteps(scope) : null;
    let prediction=P.evaluate(localOwn,localEnemy,squad.support,C.predictor,terrainSafe,terrain);
    const baseline=prediction.outcomes.find(o=>o.behavior==='hold');
    if(name.startsWith('defend:')&&prediction.trusted&&baseline&&baseline.survival<C.reengageSurvival&&predictionBudget>0) {
      const reinforcements=readyArmy.filter(u=>desired[id(u)]==='reserve'&&dist(pos(u),center)<19)
        .sort((a,b)=>dist(pos(a),center)-dist(pos(b),center)||id(a)-id(b)).slice(0,4);
      if(reinforcements.length) {
        predictionBudget--; S.stats.predictionCalls++;
        const alternative=P.evaluate(localOwn.concat(reinforcements.map(u=>ownSnapshots[id(u)])),localEnemy,squad.support,C.predictor,terrainSafe,terrain);
        const reinforced=alternative.outcomes.find(o=>o.behavior==='hold');
        if(alternative.trusted&&reinforced&&reinforced.survival>baseline.survival+0.05) {
          reinforcements.forEach(u=>{desired[id(u)]=name;members.push(u);});
          squad.members=members.map(id); squad.state='reinforce';
          alternative.assignmentComparison={before:baseline.survival,after:reinforced.survival,added:reinforcements.map(id)};
          prediction=alternative;
        }
      }
    }
    S.predictions[name]=prediction; S.nextPrediction[name]=now+C.predictionInterval;
    const hold=prediction.trusted && prediction.outcomes.find(o=>o.behavior==='hold');
    const enemyPower=localEnemy.reduce((v,u)=>v+P.power(u),0);
    const friendlyPower=localOwn.reduce((v,u)=>v+P.power(u),0);
    const shouldRetreat=prediction.trusted?(prediction.choice==='retreat'&&prediction.actionReliable&&hold.survival<C.retreatSurvival):enemyPower*C.defenseMargin>friendlyPower;
    if(workerScreen) { squad.state=defensiveState; squad.reason='fire behind nearby worker screen'; }
    else if(shouldRetreat) { squad.state='retreat'; squad.since=now; squad.reason=prediction.trusted?'forecast losses':'conservative unsupported-fight fallback'; }
    else if(squad.state==='retreat'&&now-squad.since>C.retreatSeconds&&(!hold||hold.survival>=C.reengageSurvival)) squad.state=name==='main'?(S.launched&&!S.regroup?'attack':'gather'):defensiveState;
    else if(squad.state!=='retreat') squad.reason=prediction.trusted?'forecast '+prediction.choice:'hold near support; model uncertain';
  }
  if(squad.state==='retreat') squad.objective=squad.support;
  // New units travel to the squad before participating in its local micro.
  squad.reinforcing=members.filter(u=>squad.state==='attack'&&dist(pos(u),center)>14&&
    (advancingWave || (u.getX()-center.x)*(squad.objective.x-center.x)+(u.getY()-center.y)*(squad.objective.y-center.y)<0)).map(id);
  for(const u of members) {
    const a=ownSnapshots[id(u)];
    if(name==='relief' && dist(a,reliefBase)>12) {move(u,reliefBase,'AMove');continue;}
    if(S.regroup && name==='main' && dist(a,rally)>13) { move(u,rally); continue; }
    // Once at the fallback point, fire from cover instead of repeatedly walking into the Castle.
    const marchingToNatural=commitNatural && name==='escort';
    if(squad.state==='retreat' && dist(a,squad.support)>7 && !marchingToNatural) { move(u,squad.support); continue; }
    if(squad.reinforcing.includes(id(u))) { move(u,center); continue; }
    const enemies=visible.filter(e=>dist(e,a)<a.range+6);
    const target=P.target(a,enemies,observations);
    const close=enemies.filter(e=>e.damage>0).sort((x,y)=>dist(x,a)-dist(y,a)||x.id-y.id)[0];
    if(a.type==='Archer'&&a.ready>8&&enemies.some(e=>e.splash>0)&&
        observations.some(f=>f.id!==a.id&&!f.building&&dist(a,f)<1.1)&&close) {
      const d=Math.max(0.1,dist(a,close)),sign=a.id%2?1:-1;
      move(u,{x:a.x+(close.y-a.y)/d*sign*1.5,y:a.y-(close.x-a.x)/d*sign*1.5});continue;
    }
    const step=defensiveStep(a,close,enemies,localOwn.filter(w=>militia[w.id]),workerScreen,marchingToNatural);
    if(step) { move(u,step); continue; }
    const prediction=S.predictions[name];
    const hasCloseThreat=enemies.some(e=>e.damage>0&&P.edge(a,e)<=Math.max(e.range,a.range)+1.5);
    const canApproach=!prediction||!hasCloseThreat||(prediction.trusted&&(prediction.actionReliable ?
      prediction.choice==='approach' : squad.state==='attack'&&!enemies.some(e=>e.building&&e.damage>0&&P.edge(a,e)<=e.range+1)));
    const sharedWolf=marchingToNatural && a.type==='Archer' && workerDefense?.pulled>0 &&
      enemies.find(e=>e.type==='Wolf' && e.id===workerDefense.target && P.edge(a,e)<=a.range+4 &&
        dist(e,squad.objective)<13 && localOwn.some(w=>militia[w.id]&&dist(w,e)<6));
    if(sharedWolf) {
      const wolf=enemyWrappers.find(e=>id(e)===sharedWolf.id);
      if(wolf) order('Attack',[u],{unit:wolf},2);
    } else if(target&&P.edge(a,target)<=a.range) {
      const wrapper=enemyWrappers.concat(enemyBuildings).find(e=>id(e)===target.id);
      if(wrapper) order('Attack',[u],{unit:wrapper},2);
    } else if(localEnemy.length&&!canApproach&&!(commitNatural && name==='escort' && dist(a,squad.objective)>8)) order('Hold Position',[u],null,3);
    else if(dist(a,squad.objective)>6) move(u,squad.objective,marchingToNatural||['attack','escort','counter'].includes(squad.state)?'AMove':'Move');
    else order('Hold Position',[u],null,3);
  }
}
// A paid Castle has a fixed footprint. Give crossing troops and miners the last
// movement order this update, until the builder establishes the foundation.
if(S.pending.Castle) {
  const p=S.pending.Castle,size=scope.getTypeFieldValue('castle','size');
  for(const a of observations) {
    if(a.id===p.worker || !onFootprint(a,p,size) || !canClearSite(a)) continue;
    const w=byID[a.id],margin=Math.ceil(a.radius)+2;
    const exits=[{x:p.x-1-margin,y:a.y},{x:p.x-1+size+margin,y:a.y},
      {x:a.x,y:p.y-1-margin},{x:a.x,y:p.y-1+size+margin}].sort((l,r)=>dist(a,l)-dist(a,r));
    for(const exit of exits) {
      const dest=reachableFrom(w,exit.x,exit.y);
      if(!dest || onFootprint({...dest,radius:a.radius},p,size)) continue;
      order('Move',[w],dest,1);
      break;
    }
  }
}
// While holding the natural, let Archers cover an engaged squadmate.
const coverOrders=new Set();
function coverArchers(anchor) {
  const archers=army.filter(u=>u.getTypeName()==='Archer' && dist(pos(u),anchor)<=9);
  const contacts=[];
  for(const enemy of enemyWrappers) {
    if(enemy.getTypeName()!=='Wolf') continue;
    const foe=visible.find(e=>e.id===id(enemy));
    const victim=archers.find(u=>id(u)===enemy.getValue('targetUnit')?.id);
    if(victim && P.edge(ownSnapshots[id(victim)],foe)<=foe.range+0.8) contacts.push({enemy,foe,victim});
  }
  contacts.sort((l,r)=>l.victim.getCurrentHP()-r.victim.getCurrentHP() || l.foe.id-r.foe.id);
  for(const {enemy,foe,victim} of contacts) {
    if(coverOrders.has(id(victim))) continue;
    const a=ownSnapshots[id(victim)];
    const guards=archers.filter(g=>g!==victim && !coverOrders.has(id(g)) &&
      !contacts.some(c=>c.victim===g) && P.edge(ownSnapshots[id(g)],foe)<=ownSnapshots[id(g)].range+2.5)
      .sort((l,r)=>dist(pos(l),foe)-dist(pos(r),foe)||id(l)-id(r));
    if(!guards.length) continue;
    const g=guards[0],back=pos(g),guard=ownSnapshots[id(g)];
    function shortStep(unit,score) {
      const start=pos(unit);let best=null,value=score(start);
      for(let dx=-2;dx<=2;dx++) for(let dy=-2;dy<=2;dy++) {
        const p={x:Math.round(start.x)+dx,y:Math.round(start.y)+dy};
        if(dist(p,start)>2.8 || dist(p,anchor)>7 ||
           !scope.positionIsPathable(p.x,p.y) || !scope.isReachable(Math.ceil(start.x),Math.ceil(start.y),p.x,p.y)) continue;
        const candidate=score(p)-0.15*dist(start,p);
        if(candidate>value){best=p;value=candidate;}
      }
      return best;
    }
    if(P.edge(guard,foe)>guard.range) {
      const point=shortStep(g,p=>{
        const gap=dist(p,foe)-foe.radius-guard.radius;
        if(gap<foe.range+1 || visible.some(e=>!e.building && e.damage>0 && dist(e,p)<e.range+e.radius+guard.radius+0.8)) return -Infinity;
        return -Math.max(0,gap-guard.range+0.3);
      });
      if(point){move(g,point);coverOrders.add(id(g));}
    } else {order('Attack',[g],{unit:enemy},1);coverOrders.add(id(g));}
    if(a.ready>2) {
      const point=shortStep(victim,p=>Math.min(3,dist(p,foe))-dist(p,back));
      if(point){move(victim,point);coverOrders.add(id(victim));}
    } else {order('Attack',[victim],{unit:enemy},1);coverOrders.add(id(victim));}
  }
}

if(holdTogether && !expansionMission) {
  const anchor=naturalAnchor;
  coverArchers(anchor);
  for(const u of army) {
    if(coverOrders.has(id(u)) || assetGuards.has(id(u))) continue;
    const a=ownSnapshots[id(u)];
    if(dist(a,anchor)>5) {move(u,anchor);continue;}
    const target=P.target(a,visible.filter(e=>P.edge(a,e)<=a.range && P.edge(a,e)>=a.minRange),observations);
    const victim=target && enemyWrappers.find(e=>id(e)===target.id);
    if(victim) order('Attack',[u],{unit:victim},1);
    else order('Hold Position',[u],null,1);
  }
}
// Give one melee Worker a lane through a ranged ally. Its existing attack order
// remains active while the ally makes a short step away from the contact.
function yieldToScreen() {
  const current=S.screenYield;
  if(current && now<current.until && !coverOrders.has(current.ally) && byID[current.ally]) {
    move(byID[current.ally],current.point);
    return;
  }
  S.screenYield=null;
  if(!naturalAnchor || S.launched) return;
  for(const w of workers) {
    const a=ownSnapshots[id(w)];
    if(w.getCurrentOrderName()!=='Attack' || dist(a,naturalAnchor)>12 ||
       now*20-w.getValue('tickOfLastWeaponFired')<24) continue;
    const enemyId=w.getValue('targetUnit')?.id;
    const enemy=visible.find(e=>e.id===enemyId && e.type==='Wolf');
    if(!enemy) continue;
    const gap=dist(a,enemy);
    if(gap<1.4 || gap>5) continue;
    const dx=(enemy.x-a.x)/gap,dy=(enemy.y-a.y)/gap;
    for(const ally of army) {
      if(coverOrders.has(id(ally))) continue;
      const b=ownSnapshots[id(ally)];
      const along=(b.x-a.x)*dx+(b.y-a.y)*dy;
      const across=Math.abs((b.y-a.y)*dx-(b.x-a.x)*dy);
      if(along<0 || along>gap+0.25 || across>1.25 || dist(a,b)>3.2) continue;
      let best=null,score=-Infinity;
      for(const x of [-2,-1,0,1,2]) for(const y of [-2,-1,0,1,2]) {
        const p={x:Math.round(b.x)+x,y:Math.round(b.y)+y};
        if(dist(p,b)>2.8 || dist(p,b)<0.8 || dist(p,naturalAnchor)>dist(b,naturalAnchor)+0.5 ||
           !scope.positionIsPathable(p.x,p.y) || !scope.isReachable(Math.ceil(b.x),Math.ceil(b.y),p.x,p.y)) continue;
        const lateral=Math.abs((p.y-a.y)*dx-(p.x-a.x)*dy);
        if(lateral<across+0.65 || observations.some(f=>!f.building && f.id!==b.id && dist(p,f)<1)) continue;
        const clearance=Math.min(...visible.filter(e=>e.type==='Wolf').map(e=>dist(p,e)));
        const value=clearance-0.5*dist(p,b);
        if(clearance>=Math.min(3,dist(b,enemy)) && value>score){score=value;best=p;}
      }
      if(best) {
        S.screenYield={worker:a.id,ally:b.id,point:best,until:now+2};
        move(ally,best);
        return;
      }
    }
  }
}
yieldToScreen();
// Form up while the wave is visible, allowing time for the miners to arrive.
const waitingForCover=new Set();
function prepareWolfScreen() {
  if(!naturalAnchor || S.launched || (wolfOpening && !S.is2Den)) return;
  const base=naturalAnchor;
  const wolves=visible.filter(e=>e.type==='Wolf' && dist(e,base)<24);
  const line=army.filter(u=>dist(pos(u),base)<19);
  if(!line.length || wolves.length<4 || wolves.length<line.length) return;
  const front=wolves.reduce((a,b)=>dist(a,base)<=dist(b,base)?a:b);
  const crew=workers.filter(w=>defence.assisting.has(id(w)) && dist(pos(w),base)<13);
  if(!crew.length) return;
  const bows=line.filter(u=>u.getTypeName()==='Archer').map(u=>ownSnapshots[id(u)]);
  if(!bows.length) return;
  const covered=wolves.filter(foe=>bows.some(b=>P.edge(b,foe)<=b.range));
  for(const worker of crew) {
    if(contactMine(worker))continue;
    militia[id(worker)]=true;
    const a=ownSnapshots[id(worker)];
    const victim=covered.slice().sort((l,r)=>dist(a,l)-dist(a,r)||l.id-r.id)[0];
    if(victim) {
      order('Attack',[worker],{unit:enemyWrappers.find(w=>id(w)===victim.id)},1);
    } else {
      // Assemble just in front of a bow. Supersede individual chase orders until
      // a Wolf enters its firing range, including any outstanding mineral walk.
      waitingForCover.add(a.id);
      if(S.mineralScreens) delete S.mineralScreens[a.id];
      const bow=bows.reduce((l,r)=>dist(l,a)<=dist(r,a)?l:r);
      const length=Math.max(1,dist(bow,front));
      const screen={x:bow.x+(front.x-bow.x)/length*2,y:bow.y+(front.y-bow.y)/length*2};
      if(dist(a,screen)>1.3) move(worker,screen);
      else order('Hold Position',[worker],null,1);
    }
  }
  if(S.stats.firstWolfScreen===undefined) S.stats.firstWolfScreen=now;
}
prepareWolfScreen();


// Test a point against the live gap from the enemy to the ranged defender.
function inScreenGap(p,foe,ally) {
  const length=dist(foe,ally);
  if(length<0.8 || length>6) return false;
  const dx=(ally.x-foe.x)/length,dy=(ally.y-foe.y)/length;
  const along=(p.x-foe.x)*dx+(p.y-foe.y)*dy;
  return along>0.12 && along<length-0.12 && along<1.65 &&
    Math.abs((p.x-foe.x)*dy-(p.y-foe.y)*dx)<0.7;
}

function mineralScreen() {
  const plans=S.mineralScreens || (S.mineralScreens={});
  const cooldown=S.screenRest || (S.screenRest={});
  for(const key of Object.keys(cooldown)) if(cooldown[key]<=now) delete cooldown[key];
  const available=w=>!committed[id(w)] && defence.assisting.has(id(w)) && !S.evacuatingWorkers[id(w)] && id(w)!==S.scoutId &&
    !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && (!usedWorkers[id(w)] || defence.assisting.has(id(w)) || militia[id(w)]) &&
    !Object.values(S.repairs).some(r=>r.worker===id(w)) &&
    w.getCurrentHP()>0.55*w.getEffectiveValue('hp');
  // On a funded pull, the mining order first delivers carried gold to a Castle.
  // Leave the mining order in place until the delivery, even if the pull changes.
  const deliveries=S.screenDeliveries || (S.screenDeliveries={});
  for(const key of Object.keys(deliveries)) if(!byID[key]) delete deliveries[key];
  const depositing=new Set();
  for(const w of workers) {
    const wid=id(w);
    if(!available(w) || !(militia[wid] || defence.assisting.has(wid) || deliveries[wid])) {
      delete deliveries[wid];continue;
    }
    if(!w.getValue('carriedGoldAmount')) {delete deliveries[wid];continue;}
    const castle=bases.filter(b=>b.finished && b.mine).sort((a,b)=>dist(pos(w),a)-dist(pos(w),b)||a.id-b.id)[0];
    if(!castle) continue;
    deliveries[wid]=true;
    depositing.add(wid);
    scope.order('Mine',[w],{unit:castle.mine});
  }
  const threats=enemyWrappers.filter(e=>!ownSnapshots[id(e)] && visible.some(v=>v.id===id(e)&&!v.flying&&!v.building&&v.damage>0&&v.range<3));
  for(const key of Object.keys(plans)) {
    if(depositing.has(+key) || !byID[key] || !available(byID[key]) || plans[key].until<=now ||
       !threats.some(e=>id(e)===plans[key].foe) || !byID[plans[key].ally]) delete plans[key];
  }
  if(!threats.length || !army.length) return;
  let stageBudget=3;
  // Only search after the direct walk fails. Project a nearby staging tile
  // backwards from the desired gap along a mine ray, then time both legs.
  function findStagedWalk(w,p,pairs) {
    const speed=ownSnapshots[id(w)].speed;
    if(speed<=0) return null;
    const closePairs=pairs.slice().sort((a,b)=>dist(p,a.foe)-dist(p,b.foe) ||
      dist(a.foe,a.back)-dist(b.foe,b.back)).slice(0,3);
    let best=null,bestETA=Infinity;
    for(const {e,foe,ally,back} of closePairs) {
      const gap=dist(foe,back);
      if(gap<0.8) continue;
      const offset=Math.min(1,gap/2)/gap;
      const point={x:foe.x+(back.x-foe.x)*offset,y:foe.y+(back.y-foe.y)*offset};
      if(Object.values(plans).some(other=>dist(other.point,point)<0.7)) continue;
      const ranked=mines.filter(mineAvailable).map(m=>{
        const q=pos(m),len=dist(point,q),dx=(q.x-point.x)/len,dy=(q.y-point.y)/len;
        return {m,dx,dy,len,side:Math.abs((p.x-point.x)*dy-(p.y-point.y)*dx)};
      }).filter(r=>r.len>3).sort((a,b)=>a.side-b.side||id(a.m)-id(b.m)).slice(0,4);
      for(const {m,dx,dy} of ranked) for(const backstep of [1.5,3]) {
        const stage={x:Math.round(point.x-dx*backstep),y:Math.round(point.y-dy*backstep)};
        const walk=dist(p,stage),second=dist(stage,point);
        const eta=(walk+second)/speed+0.2;
        if(walk<0.6 || walk>3.5 || eta>bestETA || eta>3.5 || eta-dist(p,point)/speed>1.5) continue;
        // Reject the rounded tile when its actual ray would miss the gap.
        const projection=(point.x-stage.x)*dx+(point.y-stage.y)*dy;
        if(projection<=0 || !inScreenGap({x:stage.x+projection*dx,y:stage.y+projection*dy},foe,back)) continue;
        const clear=(from,to)=>{
          const count=Math.ceil(dist(from,to)*2);
          for(let i=1;i<=count;i++) {
            const x=Math.ceil(from.x+(to.x-from.x)*i/count),y=Math.ceil(from.y+(to.y-from.y)*i/count);
            if(!scope.positionIsPathable(x,y)) return false;
          }
          return true;
        };
        if(!clear(p,stage) || !clear(stage,point) || !scope.isReachable(Math.ceil(p.x),Math.ceil(p.y),stage.x,stage.y)) continue;
        const edge=reachableFrom(w,m.getX(),m.getY());
        if(!edge || dist(edge,pos(m))>4) continue;
        bestETA=eta;
        best={mine:id(m),foe:id(e),ally:id(ally),point,stage,staged:true,until:now+eta+0.5};
      }
    }
    return best;
  }

  for(const w of workers) {
    const wid=id(w),p=pos(w);
    if(waitingForCover.has(wid) || depositing.has(wid) || !available(w) || cooldown[wid] || !militia[wid] && !defence.assisting.has(wid)) continue;
    let plan=plans[wid];
    if(!plan) {
      if(w.getValue('carriedGoldAmount') || Object.values(plans).filter(p=>!p.leader).length>=4 || now*20-w.getValue('tickOfLastWeaponFired')<20) continue;
      let bestScore=Infinity;
      const pairs=[];
      for(const e of threats) {
        const foe=pos(e);
        if(dist(p,foe)>7 || dist(p,foe)<1.25) continue;
        for(const ally of army) {
          const back=pos(ally);
          if(dist(back,foe)>6 || inScreenGap(p,foe,back)) continue;
          pairs.push({e,foe,ally,back});
        }
      }
      if(!pairs.length) continue;
      // The AI API supplies reachability, not a preview of the mining path.
      // Compare short, terrain-clear approaches; the live position controls the handoff.
      for(const m of mines) {
        if(!mineAvailable(m)) continue;
        const mine=pos(m),length=dist(p,mine);
        if(length<3) continue;
        const dx=(mine.x-p.x)/length,dy=(mine.y-p.y)/length;
        for(let step=0.5;step<=Math.min(7,length-2);step+=0.5) {
          const q={x:p.x+step*dx,y:p.y+step*dy};
          if(!scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y))) break;
          for(const pair of pairs) {
            if(!inScreenGap(q,pair.foe,pair.back)) continue;
            const score=step+dist(q,pair.foe)*0.25;
            if(score>=bestScore || Object.values(plans).some(other=>dist(other.point,q)<0.7)) continue;
            const edge=reachableFrom(w,mine.x,mine.y);
            if(!edge || dist(edge,mine)>4) continue;
            bestScore=score;
            plan={mine:id(m),foe:id(pair.e),ally:id(pair.ally),point:q,until:now+2.5};
          }
        }
      }
      if(!plan && stageBudget>0) {
        stageBudget--;
        S.stats.stageSearches=(S.stats.stageSearches||0)+1;
        plan=findStagedWalk(w,p,pairs);
        if(plan) S.stats.stageChosen=(S.stats.stageChosen||0)+1;
      }
      if(!plan) continue;
      plans[wid]=plan;
      // Bring the adjacent pack on the same click, including nearby miners.
      for(const other of workers) {
        const key=id(other);
        if(!contactMine(other) && !waitingForCover.has(key) && !plan.staged && !other.getValue('carriedGoldAmount') && !plans[key] && !cooldown[key] && available(other) && dist(p,pos(other))<=3) {
          plans[key]={...plan,leader:wid,until:plan.until+(other.getValue('carriedGoldAmount')?1:0)};
        }
      }
    }
  }
  // Dispatch after recruiting so even Workers earlier in ID order leave together.
  for(const w of workers) {
    const wid=id(w),plan=plans[wid];
    if(plan && contactMine(w)){delete plans[wid];continue;}
    if(!plan) continue;
    const mine=mines.find(m=>id(m)===plan.mine);
    const foe=threats.find(e=>id(e)===plan.foe), ally=byID[plan.ally];
    if(!mine || !foe || !ally) continue;
    function check() {
      if(plans[wid]!==plan) return true;
      const t=scope.getCurrentGameTimeInSec(),a=pos(w),e=pos(foe),b=pos(ally);
      if(!w.getValue('isAlive') || !foe.getValue('isAlive') || !ally.getValue('isAlive') ||
         !scope.canSeeField(e.x,e.y) || w.getCurrentHP()<=0.55*w.getEffectiveValue('hp') ||
         (!plan.leader && w.getValue('carriedGoldAmount')) || dist(e,b)>6) {
        if(w.getCurrentOrderName()==='Mine' || plan.stage && w.getCurrentOrderName()==='Move') scope.order('Stop',[w]);
        delete plans[wid];cooldown[wid]=t+1;return true;
      }
      if(t>=plan.until) {
        // Resume screening at a defended expansion when the Wolf still targets the bow.
        const guarding=foe.getValue('targetUnit')?.id===id(ally) &&
          bases.some(base=>base.id!==S.startingCastleId && dist(base,b)<14);
        if(guarding && screenArchers(w,e).length) order('Attack',[w],{unit:foe},1);
        else if(guarding) scope.order('AMove',[w],e);
        else if(w.getCurrentOrderName()==='Mine' || plan.stage && w.getCurrentOrderName()==='Move') scope.order('Stop',[w]);
        delete plans[wid];cooldown[wid]=t+1;return true;
      }
      if(inScreenGap(a,e,b)) {
        if(screenArchers(w).length)scope.order('Hold Position',[w]); else scope.order('AMove',[w],a);
        if(plan.staged && !plan.stage) S.stats.stageInserted=(S.stats.stageInserted||0)+1;
        S.screenInsertions=(S.screenInsertions||0)+1;
        delete plans[wid];cooldown[wid]=t+2;return true;
      }
      if(plan.stage && dist(a,plan.stage)<0.7) {
        delete plan.stage;
        scope.order('Mine',[w],{unit:mine});
        S.stats.stageReached=(S.stats.stageReached||0)+1;
      }
      return false;
    }
    if(check()) continue;
    if(plan.stage) move(w,plan.stage);
    else scope.order('Mine',[w],{unit:mine});
    // Nine checks finish before the next normal AI update; no callback chain.
    for(let ms=100;ms<=900;ms+=100) scope.setTimeout(check,ms);
  }
}
mineralScreen();

// A faster simulation-timed micro pass runs the same policy with fresh visibility,
// but macro and prediction remain once per normal update (no callback chains).
if(!S.fastScheduled) {
  S.fastScheduled=true;
  scope.setTimeout(function(){
    S.fastScheduled=false;
    const t=scope.getCurrentGameTimeInSec();
    const friends=scope.getUnits({player:me}).sort(byId);
    const enemies=scope.getUnits({enemyOf:me}).filter(u=>visibleEnemy(u,Math.round(t*20))).sort(byId);
    const fs=friends.map(u=>P.snapshot(u,t)), es=enemies.map(u=>P.snapshot(u,t));
    for(const u of friends) {
      if(forwardMembers.has(id(u))||S.wallSeats[id(u)]||!['Archer','Catapult'].includes(u.getTypeName())||id(u)===S.scoutId||S.guardTargets[id(u)]) continue;
      if(u.getCurrentOrderName()==='Move') continue;
      const q=S.squads[S.assignment[id(u)]];
      if(!q||(q.state==='retreat'&&dist(pos(u),q.support)>7&&!(S.assignment[id(u)]==='escort'&&t<S.naturalHold?.until))) continue;
      const a=fs.find(x=>x.id===id(u)), target=P.target(a,es.filter(e=>dist(a,e)<a.range+2),fs);
      const close=es.filter(e=>e.damage>0).sort((x,y)=>dist(x,a)-dist(y,a)||x.id-y.id)[0];
      if(close&&((a.minRange&&P.edge(a,close)<a.minRange+1)||(a.type==='Archer'&&P.edge(a,close)<2&&a.ready>8))) continue;
      if(target&&P.edge(a,target)<=a.range) {
        const w=enemies.find(e=>id(e)===target.id);
        if(w) combatOrder('Attack',[u],{unit:w});
      }
    }
  },C.microMilliseconds);
}
// Keep sight over the chosen mine when an arriving escort loses the building area.
if(expansionMission && bases.length<expansionMission.number && !S.pending.Castle && !S.launched && !attacking){
  const m=expansionMission, size=scope.getTypeFieldValue('castle','size');
  const dir=Math.atan2(home.y-m.y,home.x-m.x);
  let found=false;
  for(let i=0;i<160 && !found;i++){
    const k=i%32,t=dir+Math.ceil(k/2)*(k%2?1:-1)*Math.PI/16,r=9+Math.floor(i/32);
    const x=Math.round(m.x+r*directionCos(t)-size/2),y=Math.round(m.y+r*directionSin(t)-size/2);
    if(x<2||y<2||x+size>=mapIntel.width||y+size>=mapIntel.height)continue;
    if(scope.getHeightLevel(x-1+size/2,y-1+size/2)!==scope.getHeightLevel(m.x,m.y))continue;
    if(scope.canSeeField(x,y)&&scope.canSeeField(x+size-1,y)&&scope.canSeeField(x,y+size-1)&&scope.canSeeField(x+size-1,y+size-1)&&!crowdsRamp(x,y,size))found=true;
  }
  if(!S.escortCoverage || S.escortCoverage.mine!==m.mine)S.escortCoverage={mine:m.mine};
  if(found)S.escortCoverage.hadSight=true;
  if(!found && S.escortCoverage.hadSight)S.escortCoverage.restore=true;
}else delete S.escortCoverage;
// Keep the builder covered and use a spare escort to expose the approach from the far side.
if(expansionMission && !S.pending.Castle && bases.length<expansionMission.number && !attacking && !S.launched){
  const m=expansionMission;
  const group=army.filter(u=>u.getTypeName()==='Archer' && S.assignment[id(u)]==='escort').sort(byId);
  const rear=bases.slice().sort((a,b)=>dist(a,m)-dist(b,m))[0]||home;
  if(S.escortCoverage?.restore && group.length>=2 && missionBuilder){
    const cover=group.slice().sort((a,b)=>dist(pos(a),pos(missionBuilder))-dist(pos(b),pos(missionBuilder))||byId(a,b))[0];
    const bow=group.find(u=>u!==cover);
    const dx=m.x-rear.x,dy=m.y-rear.y,len=Math.max(1,Math.hypot(dx,dy));
    const direction=Math.atan2(dy,dx);
    const options=[0,Math.PI/3,-Math.PI/3,Math.PI/2,-Math.PI/2].map(a=>{
      const x=m.x+8*directionCos(direction+a),y=m.y+8*directionSin(direction+a);
      const q=reachableFrom(bow,x,y);
      if(!q || dist(q,{x,y})>3 || scope.getHeightLevel(q.x,q.y)!==scope.getHeightLevel(m.x,m.y))return null;
      const separation=dist(q,pos(cover));
      const sight=[[-2,-2],[2,2],[-2,2],[2,-2]].filter(([i,j])=>!scope.canSeeField(q.x+i,q.y+j)).length;
      return {q,value:sight+Math.min(12,separation)*.2-dist(pos(bow),q)*.12};
    }).filter(Boolean).sort((a,b)=>b.value-a.value);
    if(options.length && !visible.some(e=>e.damage>0 && dist(e,pos(bow))<7) && dist(pos(bow),options[0].q)>2)combatOrder('AMove',[bow],options[0].q);
  }
}
// Use one spare escort to inspect a footprint the Castle planner could not see.
if(expansionMission && missionBuilder && !S.pending.Castle && !S.launched && !attacking &&
   bases.length<expansionMission.number && dist(pos(missionBuilder),expansionMission)<8 &&
   blocking==='no visible safe reachable site / builder for Castle' && foggedPads.size){
  const mission=expansionMission;
  if(S.padSurvey?.mine!==mission.mine)S.padSurvey={mine:mission.mine,since:now};
  const survey=S.padSurvey;
  const escorts=army.filter(u=>u.getTypeName()==='Archer' && S.assignment[id(u)]==='escort')
    .sort((a,b)=>dist(pos(a),pos(missionBuilder))-dist(pos(b),pos(missionBuilder)) || byId(a,b));
  if(now-survey.since>=4 && escorts.length>=2){
    const bow=escorts.find((u,i)=>i>0 && id(u)===survey.bow) || escorts[1];
    const p=pos(bow);
    if(!visible.some(e=>e.damage>0 && (!e.building || e.range>0) && P.edge(ownSnapshots[id(bow)],e)<Math.max(4,e.range+1))){
      const pads=[...foggedPads.values()];
      if(!survey.point || now>=survey.until || dist(p,survey.point)<1.2){
        const ranked=pads.map(q=>{
          const covered=pads.filter(other=>dist(other,q)<4).length;
          return {q,value:covered/(4+dist(p,q))};
        }).sort((l,r)=>r.value-l.value);
        survey.point=null;
        for(const {q} of ranked){
          const dest=reachableFrom(bow,q.x,q.y);
          if(dest && dist(dest,q)<3 && dist(p,dest)>1.2){
            survey.point=dest;survey.until=now+4;break;
          }
        }
      }
      if(survey.point){survey.bow=id(bow);combatOrder('AMove',[bow],survey.point);}
    }else delete survey.bow;
  }
}else delete S.padSurvey;
if(!S.launched && !attacking && visible.some(e=>e.type==='Wolf' && bases.some(b=>dist(e,b)<22))){
  function defendWithBows(){
    const time=scope.getCurrentGameTimeInSec();
    let enemies=scope.getUnits({enemyOf:me,type:'Wolf'}).filter(u=>visibleEnemy(u,Math.round(time*20))).sort(byId);

    if(!lightWolfWall)enemies=enemies.filter(e=>!defence.confirmedContacts.has(id(e)));
    if(!enemies.some(e=>bases.some(b=>dist(pos(e),b)<22)))return;
    const friendly=scope.getUnits({player:me}).sort(byId);
    const bows=friendly.filter(u=>u.getTypeName()==='Archer' && !mainRaiderGuards.has(id(u)));
    const miners=friendly.filter(u=>u.getTypeName()==='Worker' && !committed[id(u)] && canScreenWolf(id(u)));
    const distance=(a,b)=>dist(pos(a),pos(b));
    function attack(u,target){
      if(!blockWorkerPursuit(u,'Attack',{unit:target}) && (u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==id(target))) combatOrder('Attack',[u],{unit:target});
    }
    const enemy=enemyStarts[0];
    const sites=bases.filter(b=>b.mine);
    const anchor=sites.slice().sort((a,b)=>{
      const danger=v=>enemies.filter(e=>dist(pos(e),v)<19).length;
      // Fixed-team maps can have no assigned enemy starts. Keep site order on ties.
      return danger(b)-danger(a)||(enemy ? dist(a,enemy)-dist(b,enemy) : 0);
    })[0]||home;
    const focus=anchor;
    const fights=enemies.map(e=>({e,miners:miners.filter(w=>distance(w,e)<4.5),wolves:enemies.filter(f=>distance(f,e)<6)}))
      .filter(t=>t.miners.length).sort((a,b)=>(b.miners.length+2*b.wolves.length)-(a.miners.length+2*a.wolves.length)||byId(a.e,b.e));
    const battle=fights[0];
    const mission=S.expansionMission;
    const escort=!independentNatural && mission && sites.length<mission.number && bows.slice().sort((a,b)=>dist(pos(a),mission)-dist(pos(b),mission)||byId(a,b))[0];
    for(const bow of bows){
      const wallDefender=lightWolfWall && screenBows.some(u=>id(u)===id(bow));
      if((S.wallSeats[id(bow)] && !wallDefender) || id(bow)===S.scoutId || !bases.some(b=>dist(pos(bow),b)<23))continue;
      // A wall post sets the firing position. A Wolf closing on the Archer
      // takes priority until the Archer has room to fire from cover again.
      if(wallDefender && !enemies.some(e=>distance(bow,e)<3.5 ||
        (e.getValue('targetUnit')?.id===id(bow) && distance(bow,e)<5.8)))continue;
      if(S.padSurvey?.bow===id(bow) && !enemies.some(e=>distance(bow,e)<6))continue;
      if(bow===escort && !enemies.some(e=>distance(bow,e)<5.8 || dist(pos(e),mission)<7)){
        const q=reachableFrom(bow,mission.x,mission.y);
        if(q && dist(pos(bow),q)>4)combatOrder('AMove',[bow],q);
        continue;
      }
      if(!enemies.length){
        const q=reachableFrom(bow,focus.x,focus.y);
        if(q && dist(pos(bow),q)>3) combatOrder('AMove',[bow],q);
        continue;
      }
      const p=pos(bow),wolves=enemies.slice().sort((a,b)=>distance(bow,a)-distance(bow,b)||id(a)-id(b));
      const near=wolves[0],gap=distance(bow,near),ready=P.snapshot(bow,time).ready;
      const targets=wolves.filter(e=>distance(bow,e)<=5.8).sort((a,b)=>a.getCurrentHP()-b.getCurrentHP()||id(a)-id(b));
      if(targets.length && ready<=2){attack(bow,targets[0]);continue;}
      if(!wallDefender && battle && distance(bow,battle.e)>5.6 && gap>4 && ready<=3){
        const screen=battle.miners.reduce((c,w)=>({x:c.x+w.getX()/battle.miners.length,y:c.y+w.getY()/battle.miners.length}),{x:0,y:0});
        const dx=screen.x-battle.e.getX(),dy=screen.y-battle.e.getY(),len=Math.max(1,Math.hypot(dx,dy));
        const point=reachableFrom(bow,screen.x+2*dx/len,screen.y+2*dy/len);
        if(point)combatOrder('Move',[bow],point);continue;
      }
      if(gap>5.8 && dist(pos(near),anchor)>10){
        const safe=reachableFrom(bow,anchor.x,anchor.y);
        if(safe && dist(p,safe)>3)combatOrder('AMove',[bow],safe);
        else if(bow.getCurrentOrderName()!=='Hold Position')combatOrder('Hold Position',[bow]);
        continue;
      }
      if(gap<5.8 && (wallDefender || near.getValue('targetUnit')?.id===id(bow) || gap<3)){
        const dir=Math.atan2(p.y-near.getY(),p.x-near.getX());
        let best=null;
        for(const offset of [0,0.65,-0.65,1.3,-1.3,1.95,-1.95,3.14]){
          const q={x:Math.round(p.x+4*directionCos(dir+offset)),y:Math.round(p.y+4*directionSin(dir+offset))};
          if(!scope.positionIsPathable(q.x,q.y)||!scope.isReachable(Math.ceil(p.x),Math.ceil(p.y),q.x,q.y))continue;
          if(scope.getGroundDistance(Math.ceil(p.x),Math.ceil(p.y),q.x,q.y)>6)continue;
          const clearance=Math.min(...wolves.slice(0,5).map(e=>dist(pos(e),q)));
          const support=Math.min(16,...miners.map(w=>dist(pos(w),q)));
          const hx=q.x-near.getX(),hy=q.y-near.getY(),length=hx*hx+hy*hy||1;
          const blocking=miners.filter(w=>{
            const fraction=((w.getX()-near.getX())*hx+(w.getY()-near.getY())*hy)/length;
            if(fraction<0 || fraction>1.1)return false;
            return Math.hypot(w.getX()-near.getX()-fraction*hx,w.getY()-near.getY()-fraction*hy)<1.8;
          }).length;
          const score=Math.min(8,clearance)-.55*support+1.6*Math.min(3,blocking);
          if(!best||score>best.score)best={q,score};
        }
        if(best)combatOrder('Move',[bow],best.q);
      }else attack(bow,near);
    }
    if(lightWolfWall)return; // The wall routine already staffed its Worker guard.
    enemies=enemies.filter(e=>!defence.coveredContacts.has(id(e)));
    if(!enemies.length)return;
    const retainedMiner=w=>!defence.assisting.has(id(w)) && defence.miningLines.some(point=>dist(pos(w),point)<14);
    // Orders take effect next tick. A newly assigned builder can still show
    // its old Mine or Attack order during this immediate micro pass.
    const towerBuilders=new Set();
    if(S.is2Den){
      if(S.pending.Watchtower)towerBuilders.add(S.pending.Watchtower.worker);
      for(const tower of typed('Watchtower'))if(isTwoDenTower(tower) && tower.isUnderConstruction())
        towerBuilders.add(S.repairs[id(tower)]?.worker);
    }
    const guards=new Map();
    if(enemies.length>=4){
      for(const bow of bows){
        const foe=enemies.slice().sort((a,b)=>distance(bow,a)-distance(bow,b)||byId(a,b))[0];
        const gap=distance(bow,foe);
        if(gap<4 || gap>15)continue;
        const q={x:bow.getX()+2*(foe.getX()-bow.getX())/gap,y:bow.getY()+2*(foe.getY()-bow.getY())/gap};
        const w=miners.filter(w=>!towerBuilders.has(id(w)) && !retainedMiner(w) && !guards.has(id(w)) && w.getCurrentHP()>.7*w.getEffectiveValue('hp') &&
          !Object.values(S.buildingRepairers||{}).includes(id(w)) && id(w)!==S.expansionMission?.builder && id(w)!==S.pending.Castle?.worker &&
          !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && distance(w,bow)<10)
          .sort((a,b)=>dist(pos(a),q)-dist(pos(b),q)||byId(a,b))[0];
        if(w)guards.set(id(w),q);
      }
    }
    for(const w of miners){
      if(towerBuilders.has(id(w)) || retainedMiner(w) || contactMine(w))continue;
      if(w.getCurrentOrderName()==="Mine" && !enemies.some(e=>distance(w,e)<3 || (e.getValue("targetUnit")?.id===id(w) && distance(w,e)<5)))continue;
      if(Object.values(S.buildingRepairers||{}).includes(id(w)) || id(w)===S.expansionMission?.builder || S.pending.Castle?.worker===id(w) || /^Build |^Repair$/.test(w.getCurrentOrderName()||''))continue;
      const near=enemies.slice().sort((a,b)=>distance(w,a)-distance(w,b)||id(a)-id(b))[0];
      if(guards.has(id(w)) && distance(w,near)>3){
        const q=guards.get(id(w)),step=reachableFrom(w,q.x,q.y);
        if(step && dist(pos(w),step)>1.2)scope.order('Move',[w],step);
        continue;
      }
      const local=miners.filter(m=>distance(m,near)<6);
      const gap=distance(w,near);
      if(gap<5.2 && local.length>=2){
        const tick=Math.round(time*20);
        const wait=w.getEffectiveValue('weaponCooldown')-(tick-w.getValue('tickOfLastWeaponFired'));
        const reach=enemies.filter(e=>distance(w,e)<1.35);
        if(reach.length && wait<=7){
          const v=reach.sort((a,b)=>a.getCurrentHP()-b.getCurrentHP()||byId(a,b))[0];
          attack(w,v);continue;
        }
        if(wait>7 && gap>1.1){
          const wx=w.getX(),wy=w.getY(),vx=near.getX()-wx,vy=near.getY()-wy;
          const mine=bases.filter(b=>b.finished&&b.mine).map(b=>b.mine).find(m=>{
            const dx=m.getX()-wx,dy=m.getY()-wy;
            return (dx*vx+dy*vy)/(Math.hypot(dx,dy)*gap||1)>.65;
          });
          if(mine){scope.order('Mine',[w],{unit:mine});continue;}
        }
      }
      if(gap<5 && local.length>=2 && w.getCurrentHP()>w.getEffectiveValue('hp')*.45){
        attack(w,near);
      }else if(gap<4 && near.getValue('targetUnit')?.id===id(w)){
        const safe=bases.filter(b=>b.finished && b.mine).sort((a,b)=>dist(pos(b.mine),pos(near))-dist(pos(a.mine),pos(near))||a.id-b.id)[0];
        if(safe && w.getCurrentOrderName()!=='Mine')scope.order('Mine',[w],{unit:safe.mine});
      }else if(gap>6 && w.getCurrentOrderName()==='Attack'){
        const site=bases.find(b=>b.id===S.jobs[id(w)]) || bases[0];
        if(site?.mine)scope.order('Mine',[w],{unit:site.mine});
      }
    }
  }
  defendWithBows();
  for(const delay of [200,400,600,800])scope.setTimeout(defendWithBows,delay);
}
// Cover a withdrawing ally. Fire a ready shot during a short move, then resume its destination.
if(visible.some(e=>!e.building && e.range>2 && e.damage>0)){
  function coverWithdrawal(){
    const t=scope.getCurrentGameTimeInSec(),tick=Math.round(t*20);
    const enemies=scope.getUnits({enemyOf:me}).filter(u=>visibleEnemy(u,tick)).map(u=>({u,s:P.snapshot(u,t)}));
    const byTarget=new Map();
    for(const e of enemies){
      if(e.s.damage<=0 || e.s.range<=2 || !e.s.targetId)continue;
      if(!byTarget.has(e.s.targetId))byTarget.set(e.s.targetId,[]);
      byTarget.get(e.s.targetId).push(e);
    }
    for(const bow of scope.getUnits({player:me,type:'Archer'}).sort(byId)){
      const a=P.snapshot(bow,t);
      if(S.wallSeats[a.id] || a.id===S.scoutId || a.ready>2 || a.windup || bow.getCurrentOrderName()==='Attack')continue;
      const options=enemies.filter(e=>e.s.range>2 && byTarget.has(e.s.targetId) && ownSnapshots[e.s.targetId] && P.edge(a,e.s)<=a.range && P.edge(e.s,ownSnapshots[e.s.targetId])<=e.s.range+1);
      if(!options.length)continue;
      const direct=byTarget.get(a.id)||[];
      if(direct.length && direct.reduce((sum,e)=>sum+e.s.damage,0)*2>=a.hp)continue;
      const target=options.sort((l,r)=>l.s.hp-r.s.hp || P.edge(a,l.s)-P.edge(a,r.s)||byId(l.u,r.u))[0];
      combatOrder('Attack',[bow],{unit:target.u});
    }
  }
  coverWithdrawal();
  for(const delay of [250,500,750])scope.setTimeout(coverWithdrawal,delay);
}
// Cover the Castle with local Archers counted by the relief forecast.
if(!S.launched && !attacking && S.relief && !S.relief.units.length){
  const base=bases.find(b=>b.id===S.relief.base && b.finished);
  const hitters=base && visible.filter(e=>e.targetId===base.id && !e.building && e.damage>0 && P.edge(e,ownSnapshots[base.id])<=e.range+.75);
  if(hitters?.length){
    const line=army.filter(u=>u.getTypeName()==='Archer' && id(u)!==S.scoutId && dist(pos(u),base)<15);
    for(const bow of line){
      const a=ownSnapshots[id(bow)];
      const foe=hitters.slice().sort((l,r)=>Number(P.edge(a,r)<=a.range)-Number(P.edge(a,l)<=a.range)||P.edge(a,l)-P.edge(a,r)||l.hp-r.hp)[0];
      const target=enemyWrappers.find(u=>id(u)===foe.id);
      if(!S.wallSeats[id(bow)] && target && P.edge(a,foe)<=a.range+3 && (bow.getCurrentOrderName()!=='Attack' || a.targetId!==foe.id)){
        combatOrder('Attack',[bow],{unit:target});
        delete S.orders[a.id];
      }
    }
  }
}
// Enforce the same support boundary at dispatch and while an accepted target moves.
// The miners at a covered line keep their mining assignment through a Wolf probe.
function contactMine(w,selfDefense=false){
  if(S.launched || !w || committed[id(w)] || w.getTypeName()!=='Worker')return null;
  const wid=id(w),job=S.contactFighters?.[wid],a=pos(w),action=w.getCurrentOrderName()||'';
  if(/^Build |^Repair$/.test(action) || wid===S.scoutId || wid===S.expansionMission?.builder ||
     Object.values(S.pending).some(p=>p.worker===wid) || Object.values(S.repairs).some(p=>p.worker===wid))return null;
  const mineID=job?.mine || S.jobMines[wid] || (action==='Mine' && w.getValue('targetUnit')?.id);
  const base=bases.find(b=>b.finished && b.mine && id(b.mine)===mineID);
  if(!base || Math.min(dist(a,base),dist(a,pos(base.mine)))>13 ||
     (!selfDefense && !army.some(b=>b.getTypeName()==='Archer' && dist(pos(b),a)<13)))return null;
  if(visible.some(e=>e.damage>0 && e.type!=='Wolf' && dist(e,a)<12))return null;
  if(!job && !enemyWrappers.some(e=>e.getTypeName()==='Wolf' && dist(pos(e),a)<16))return null;
  return base.mine;
}
function manageMineContact(){
  const fighters=S.contactFighters??={},previous=S.wolfMotion??{};
  const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
  const wolves=scope.getUnits({enemyOf:me,type:'Wolf'}).filter(e=>visibleEnemy(e,tick));
  const movement={};
  for(const e of wolves){
    const p=pos(e),old=previous[id(e)];
    movement[id(e)]=old && tick-old.tick<=4?{x:p.x-old.x,y:p.y-old.y}:null;
    previous[id(e)]={...p,tick};
  }
  for(const key of Object.keys(previous))if(previous[key].tick!==tick)delete previous[key];
  // During reload, let the threatened bow fall back toward its miners.
  for(const bow of army.filter(u=>u.getTypeName()==='Archer')){
    if(lightWolfWall && S.wallSeats[id(bow)])continue;
    const p=pos(bow),foes=wolves.filter(e=>e.getValue('targetUnit')?.id===id(bow) && dist(p,pos(e))<4.5);
    if(!foes.length || visible.some(e=>e.damage>0 && e.type!=='Wolf' && dist(e,p)<12) ||
       tick-bow.getValue('tickOfLastWeaponFired')>=bow.getEffectiveValue('weaponCooldown')-2)continue;
    const line=bases.find(b=>b.finished && b.mine && dist(pos(b.mine),p)<12);
    if(!line)continue;
    const closest=q=>Math.min(...wolves.map(e=>dist(q,pos(e))));
    const current=closest(p);let best=null,score=-Infinity;
    for(let dx=-3;dx<=3;dx++)for(let dy=-3;dy<=3;dy++){
      const q={x:Math.round(p.x)+dx,y:Math.round(p.y)+dy},length=dist(q,p);
      if(length<1 || length>3.5 || closest(q)<current+.6 || !scope.positionIsPathable(q.x,q.y))continue;
      const walk=scope.getGroundDistance(p.x,p.y,q.x,q.y);
      if(walk<=0 || walk>length+1)continue;
      const value=Math.min(5.5,closest(q))-.55*dist(q,pos(line.mine))-.2*walk;
      if(value>score){score=value;best=q;}
    }
    if(best)combatOrder('Move',[bow],best);
  }
  for(const w of workers){
    const key=id(w),old=fighters[key],mine=contactMine(w,true),a=pos(w),action=w.getCurrentOrderName()||'';
    if(S.woundedWallMiners?.[key] || recovering[key]!==undefined || buildersAtSite.has(key) || key===S.wallGuard){delete fighters[key];continue;}
    if(!mine){if(old)delete fighters[key];continue;}
    if(!old && action!=='Mine')continue;
    const near=wolves.filter(e=>{
      const p=pos(e),gap=dist(a,p)-w.getEffectiveValue('radius')-e.getEffectiveValue('radius');
      if(e.getValue('targetUnit')?.id===key && gap<=e.getEffectiveValue('range')+.15)return true;
      const target=byID[e.getValue('targetUnit')?.id],bow=target?.getTypeName()==='Archer'?target:null;
      const pressed=bow && dist(pos(bow),p)-e.getEffectiveValue('radius')-bow.getEffectiveValue('radius')<=e.getEffectiveValue('range')+.4;
      if(gap>w.getEffectiveValue('range')+.15 && !(pressed && gap<=1.6))return false;
      const v=movement[id(e)],anchor=pressed?pos(bow):a;
      if(v && (p.x-anchor.x)*v.x+(p.y-anchor.y)*v.y>.025*Math.max(1,dist(p,anchor)))return false;
      return army.some(b=>b.getTypeName()==='Archer' && canCover(b,p,e.getEffectiveValue('radius')));
    }).sort((l,r)=>dist(pos(l),a)-dist(pos(r),a)||byId(l,r));
    if(near.length){
      const foe=near[0];fighters[key]={mine:id(mine)};
      if(action!=='Attack' || w.getValue('targetUnit')?.id!==id(foe))scope.order('Attack',[w],{unit:foe});
    }else if(old){
      scope.order('Mine',[w],{unit:mine});
      delete fighters[key];delete S.orders[key];
    }
  }
}


function screenArchers(w,point) {
  const site=S.naturalOpening?.wall?.pocket;
  if(!site || S.launched || now>=360 || (dist(pos(w),site)>24 && (!point || dist(point,site)>20)))return [];
  return army.filter(b=>S.openingBows?.includes(id(b)) && b.getValue('isAlive') && dist(pos(b),site)<=18);
}
function canCover(b,point,radius) {
  return dist(pos(b),point)<=b.getEffectiveValue('range')+b.getEffectiveValue('radius')+radius;
}
function withdrawWorker(w,bows) {
  const plans=S.workerScreenOrders??={};
  const plan=plans[id(w)]??={};
  delete plan.foe;
  delete S.orders[id(w)];
  const a=pos(w);
  const bow=bows.slice().sort((l,r)=>dist(pos(l),a)-dist(pos(r),a)||byId(l,r))[0];
  const q=bow && reachableFrom(w,bow.getX(),bow.getY());
  if(q && dist(q,pos(bow))<4 && dist(a,pos(bow))>2 && dist(q,a)>1) {
    if(!plan.returnTo || dist(q,plan.returnTo)>1 || w.getCurrentOrderName()!=='Move')scope.order('Move',[w],q);
    plan.returnTo=q;
  } else {
    if(w.getCurrentOrderName()!=='Hold Position')scope.order('Hold Position',[w]);
    delete plan.returnTo;
  }
}
function blockWorkerPursuit(w,name,target) {
  if(w.getTypeName()!=='Worker' || (name!=='Attack' && name!=='AMove'))return false;
  if(target?.unit?.getTypeName()==='Wolf' && contactMine(w))return true;
  const destination=target?.unit?pos(target.unit):target;
  const bows=screenArchers(w,destination);
  if(!bows.length)return false;
  const foe=target?.unit;
  if(foe && foe.getTypeName()!=='Wolf')return false;
  const plans=S.workerScreenOrders??={};
  if(!foe && !plans[id(w)] && !enemyWrappers.some(e=>e.getTypeName()==='Wolf' && dist(pos(e),pos(w))<14))return false;
  const point=foe?pos(foe):target;
  if(!point)return false;
  const covered=(!foe || visibleEnemy(foe,Math.round(scope.getCurrentGameTimeInSec()*20))) &&
    bows.some(b=>canCover(b,point,foe?foe.getEffectiveValue('radius'):0));
  if(bows.every(b=>dist(pos(w),pos(b))>b.getEffectiveValue('range')+1) && !plans[id(w)])return true;
  if(!covered || (plans[id(w)]?.returnTo && bows.every(b=>dist(pos(b),pos(w))>2.5))){
    withdrawWorker(w,bows);
    return true;
  }
  plans[id(w)]={foe:foe && id(foe),point};
  return false;
}
function checkWorkerScreens() {
  const plans=S.workerScreenOrders;
  if(!plans)return;
  for(const [key,plan] of Object.entries(plans)){
    const w=byID[key];
    if(w && contactMine(w)){delete plans[key];continue;}
    if(!w || !w.getValue('isAlive') || now>=360 || S.launched){delete plans[key];continue;}
    const action=w.getCurrentOrderName();
    if(!['Attack','AMove'].includes(action)){
      if(!plan.returnTo || action!=='Move' || dist(pos(w),plan.returnTo)<1.5)delete plans[key];
      continue;
    }
    const target=w.getValue('targetUnit')?.id ?? plan.foe;
    const foe=target && enemyWrappers.find(u=>id(u)===target && u.getValue('isAlive') && visibleEnemy(u,Math.round(scope.getCurrentGameTimeInSec()*20)));
    if(foe && foe.getTypeName()!=='Wolf'){delete plans[key];continue;}
    const bows=screenArchers(w),point=foe?pos(foe):plan.point;
    if((target && !foe) || !point || !bows.some(b=>canCover(b,point,foe?foe.getEffectiveValue('radius'):0)))withdrawWorker(w,bows);
  }
}
if(!S.launched && (visible.some(e=>e.type==='Wolf') || Object.keys(S.contactFighters||{}).length)){
  manageMineContact();
  for(let ms=100;ms<1000;ms+=100)scope.setTimeout(manageMineContact,ms);
}
if(!S.launched && now<360 && (Object.keys(S.workerScreenOrders||{}).length || nearWall.some(e=>e.type==='Wolf'))){
  for(let ms=50;ms<1000;ms+=50)scope.setTimeout(checkWorkerScreens,ms);
}


if(castleFight){
  const {worker,bow,target}=castleFight;
  for(const u of [worker,bow]){
    if(u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==id(target))
      combatOrder('Attack',[u],{unit:target});
  }
}
// A hit supplies an impact point and an eight-way bearing. Look for nearby
// unseen ground in that sector, then use ordinary vision to select a target.
function respondToIncomingFire() {
  const state=S.incomingFire ||= {lastHit:-1, investigations:0};
  state.responders=new Set();
  const fighters=enemyWrappers.filter(u=>u.getTypeName()!=='Worker');
  if(state.catapult && now-state.catapult.evidence>7) delete state.catapult;
  let tracked=state.catapult && fighters.find(e=>id(e)===state.catapult.id);
  for(const u of army) {
    const hit=u.getLastAttack?.();
    if(!hit || hit.time<=state.lastHit || now-hit.time>2) continue;
    const d=hit.direction, length=Math.hypot(d.x,d.y);
    if(!length) continue;
    const aligned=p=>{
      const dx=p.x-hit.x, dy=p.y-hit.y, range=Math.hypot(dx,dy);
      return range>0 && range<=13 && (dx*d.x+dy*d.y)/(length*range)>.91;
    };
    // A visible siege unit in range on the incoming bearing can be identified
    // during an ordinary unit fight as well as during an attack on a building.
    if(!state.catapult) {
      const shooter=fighters.find(e=>e.getTypeName()==='Catapult' && aligned(pos(e)) &&
        dist(pos(e),hit)<=e.getEffectiveValue('range')+2);
      if(shooter) {
        tracked=shooter;
        state.point=pos(shooter);
        state.origin={x:hit.x,y:hit.y};
        state.catapult={id:id(shooter),lastSeen:state.point,evidence:now};
      }
    }
    const pursuing=state.catapult && aligned(state.catapult.lastSeen);
    if(pursuing && tracked) {
      state.catapult.evidence=now;
      state.lastHit=hit.time;
      continue;
    }
    if(!pursuing && fighters.concat(enemyBuildings,enemyWrappers.filter(e=>e.getTypeName()==='Worker')).some(e=>
      e.getEffectiveValue('dmg')>0 && aligned(pos(e)) &&
      dist(pos(e),hit)<=e.getEffectiveValue('range')+2)) continue;
    const scouts=army.filter(a=>a.getTypeName()==='Archer' && dist(pos(a),hit)<=10);
    if(!scouts.length) continue;
    // Break a siege only when the local force is occupied with a structure.
    const sieging=army.some(a=>dist(pos(a),hit)<12 && a.getCurrentOrderName()==='Attack' &&
      enemyBuildings.some(b=>id(b)===a.getValue('targetUnit')?.id));
    if(!sieging && !pursuing) continue;
    const lead=scouts[0];
    let point=null, best=Infinity;
    for(let x=Math.max(1,Math.ceil(hit.x)-11);x<Math.min(mapIntel.width,hit.x+12);x++)
      for(let y=Math.max(1,Math.ceil(hit.y)-11);y<Math.min(mapIntel.height,hit.y+12);y++) {
        if(!aligned({x,y}) || scope.canSeeField(x,y) || !scope.positionIsPathable(x,y)) continue;
        const score=pursuing ? dist({x,y},state.catapult.lastSeen) :
          Math.hypot(x-hit.x-8*d.x/length,y-hit.y-8*d.y/length);
        if(score>=best || !scope.isReachable(Math.ceil(lead.getX()),Math.ceil(lead.getY()),x,y)) continue;
        best=score;point={x,y};
      }
    if(point) {
      if(pursuing) state.catapult.evidence=hit.time;
      state.lastHit=hit.time;state.origin={x:hit.x,y:hit.y};state.point=point;
      state.investigations++;state.first ??= now;
    }
  }
  if(!state.point || (!state.catapult && now-state.lastHit>5)) return;
  const squad=army.filter(u=>dist(pos(u),state.origin)<13);
  const nearbyThreat=fighters.filter(e=>dist(pos(e),state.point)<8).sort((a,b)=>
    Number(b.getTypeName()==='Catapult')-Number(a.getTypeName()==='Catapult') || dist(pos(a),state.point)-dist(pos(b),state.point))[0];
  if(!tracked && nearbyThreat?.getTypeName()==='Catapult') tracked=nearbyThreat;
  if(tracked) {
    const lastSeen=pos(tracked);
    state.catapult={id:id(tracked),lastSeen,evidence:now};
    state.point=lastSeen;
  }
  const threat=state.catapult ? tracked : nearbyThreat;
  for(const u of squad) {
    if(threat) {
      const snapshot=ownSnapshots[id(u)];
      if(snapshot.friendlyFire && own.some(a=>dist(pos(a),pos(threat))<snapshot.splash+ownSnapshots[id(a)]?.radius)) continue;
      combatOrder('Attack',[u],{unit:threat});
    } else if(u.getTypeName()==='Archer') combatOrder('Move',[u],state.point);
    else if(u.getCurrentOrderName()==='Attack') combatOrder('Stop',[u]);
    else continue;
    // Preserve the search order through fog. Once the shooter is visible,
    // contact micro can maneuver and fire using the newly acquired target.
    if(!threat)state.responders.add(id(u));
  }
}
respondToIncomingFire();
// Cover the builder with five Workers until the tower can fire.
// A return attack-move can immediately reacquire a retreating Wolf.
if(defendOutpost && outpost) {
  const post=pos(outpost);
  const tower=typed('Watchtower').find(b=>dist(pos(b),post)<10);
  const point=tower ? pos(tower) : post;
  const wolves=visible.filter(e=>e.type==='Wolf' && dist(e,post)<13);
  const target=wolves.sort((a,b)=>a.hp-b.hp || a.id-b.id)[0];
  const victim=target && enemyWrappers.find(u=>id(u)===target.id);
  if(!S.towerGuard) S.towerGuard=workers.filter(w=>!usedWorkers[id(w)] && !/^Build |Repair/.test(w.getCurrentOrderName()))
    .sort((a,b)=>dist(pos(a),post)-dist(pos(b),post)||byId(a,b)).slice(0,5).map(id);
  for(const w of workers) {
    if(/^Build |Repair/.test(w.getCurrentOrderName()) || S.pending.Watchtower?.worker===id(w) ||
       (tower && repairers[id(tower)]===id(w))) continue;
    // One guard stays for immediate repairs. Release the other four to the main
    // mine as soon as the tower can shoot, even if Wolves linger nearby.
    const guarding=tower && !tower.isUnderConstruction() ? id(w)===S.towerGuard[0] : S.towerGuard.includes(id(w));
    if(guarding && w.getCurrentHP()>35) {
      if(victim && dist(target,point)<5 && dist(pos(w),point)<6) scope.order('Attack',[w],{unit:victim});
      else if(dist(pos(w),point)>3) scope.order('Move',[w],point);
      else scope.order('Hold Position',[w]);
    } else if(w.getCurrentOrderName()!=='Mine' && !usedWorkers[id(w)]) scope.order('Mine',[w],{unit:mainMineBase.mine});
  }
  for(const u of army) {
    if(u.getTypeName()==='Archer' && wolves.length) {
      const a=ownSnapshots[id(u)];
      const inRange=wolves.find(e=>P.edge(a,e)<=a.range);
      if(dist(a,point)>3 && (!inRange || wolves.some(e=>P.edge(a,e)<3)))
        scope.order('Move',[u],point);
      else if(inRange) scope.order('Attack',[u],{unit:enemyWrappers.find(e=>id(e)===inRange.id)});
      else scope.order('Hold Position',[u]);
    } else if(victim && dist(target,post)<8) scope.order('Attack',[u],{unit:victim});
    else if(dist(pos(u),point)>4) scope.order('Move',[u],point);
    else scope.order('Hold Position',[u]);
  }
}

// For this two-Den wall defense, wait for Wolves to enter the protected economy.
  // Issue one group order so the distant miners start at the same time as the nearest.
  function defendInsideWall(){
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const crew=scope.getUnits({player:me,type:'Worker'});
    const visibleWolves=scope.getUnits({enemyOf:me,type:'Wolf'}).filter(w=>visibleEnemy(w,tick));
    const wolves=visibleWolves.filter(w=>shelteredByOpeningWall(pos(w),openingPlan.wall) && bases.some(b=>b.mine &&
      (dist(pos(w),pos(b.mine))<=7 || dist(pos(w),b)<=6)));
    const recovering=new Set();
    const lines=bases.filter(b=>b.finished && b.mine);
    for(const w of crew){
      if(w.getCurrentHP()>w.getEffectiveValue('hp')*.25 || !lines.length || !visibleWolves.some(e=>bases.some(b=>dist(pos(e),b)<18))){delete S.woundedWallMiners?.[id(w)];continue;}
      if(!wolves.length && !visibleWolves.some(e=>dist(pos(w),pos(e))<12) && !S.woundedWallMiners?.[id(w)])continue;
      const clearance=b=>Math.min(40,...visibleWolves.map(e=>dist(pos(e),pos(b.mine))));
      const safe=lines.filter(b=>clearance(b)>=14);
      const prior=S.woundedWallMiners?.[id(w)];
      const line=safe.find(b=>id(b.mine)===prior) || (safe.length ?
        safe.slice().sort((a,b)=>dist(pos(w),pos(a.mine))-dist(pos(w),pos(b.mine)))[0] :
        lines.slice().sort((a,b)=>clearance(b)-clearance(a))[0]);
      (S.woundedWallMiners??={})[id(w)]=id(line.mine);
      S.jobs[id(w)]=line.id;S.jobMines[id(w)]=id(line.mine);
      recovering.add(id(w));
      const target=w.getValue('targetUnit')?.id;
      if(w.getCurrentOrderName()!=='Mine' || (target!==id(line.mine) && target!==line.id))scope.order('Mine',[w],{unit:line.mine});
    }
    if(wolves.length){
      const target=wolves.sort((a,b)=>a.getCurrentHP()-b.getCurrentHP()||byId(a,b))[0];
      const entering=S.wallWorkerTarget===undefined;
      for(const w of crew){
        if(recovering.has(id(w)))continue;
        const foe=wolves.slice().sort((a,b)=>dist(pos(a),pos(w))-dist(pos(b),pos(w))||byId(a,b))[0],close=dist(pos(foe),pos(w));
        if(!entering && close<3.3 && w.getCurrentHP()<=45 && wolves.some(e=>e.getValue('targetUnit')?.id===id(w))){
          const retreat=bases.filter(b=>b.mine && b.finished).sort((a,b)=>dist(pos(b.mine),pos(foe))-dist(pos(a.mine),pos(foe)))[0];
          if(retreat){if(w.getCurrentOrderName()!=='Mine'||w.getValue('targetUnit')?.id!==id(retreat.mine))scope.order('Mine',[w],{unit:retreat.mine});continue;}
        }

        const victim=close<2.2 ? foe : target;
        if(w.getCurrentOrderName()!=='Attack'||w.getValue('targetUnit')?.id!==id(victim))scope.order('Attack',[w],{unit:victim});
      }
      S.wallWorkerTarget=id(target);
    }else if(S.wallWorkerTarget!==undefined){
      for(const w of crew){
        if(recovering.has(id(w)) || w.getCurrentOrderName()!=='Attack')continue;
        const base=bases.find(b=>b.id===S.jobs[id(w)] && b.mine) ||
          bases.filter(b=>b.mine).sort((a,b)=>dist(pos(w),a)-dist(pos(w),b))[0];
        if(base)scope.order('Mine',[w],{unit:base.mine});
      }
      delete S.wallWorkerTarget;
    }
  }
  if(groupWallDefense){
    defendInsideWall();
    for(const delay of [200,400,600,800])scope.setTimeout(defendInsideWall,delay);
  }


S.debug={incomingFire:S.incomingFire,time:now,groupedScout:S.groupedScout,holdTogether,assetDefence:S.assetDefence,expansion:{miningGoal,healthyMines:healthyMines.size,firstAttackAt:S.firstAttackAt},commander:{...S.commander,combatSupply,missingMiners,forwardComparison:S.forwardAssessment,forwardWaypoint:push?.route[push.index],pushReview:S.pushReview},phase:opening.phaseNames?.[S.phase] || phaseNames[S.phase],blocking:blocking||'building / producing',
  unitGoldTrade:trade.lastTotals && {...trade.lastTotals,defensiveLead:tradeLead},
  twoDen:S.is2Den || null,
  rushResponse:C.emergencySecondBarracks?S.firstRushReport:null,
  surplusDefenseTime:S.surplusDefenseTime,
  scouting:{id:S.scoutId||null,position:scout?pos(scout):null,mine:S.surveyMine||null,next:S.nextScout},
  supply:scope.getCurrentSupply(),capacity,cap,maxed:S.maxed,launched:S.launched,workers:workers.length,workerTarget,
  gold:scope.getGold(),reservationTarget:reserved,reserved:Math.min(budget,reserved),spendable:Math.max(0,budget-reserved),targets,
  bases:bases.map(b=>({id:b.id,x:b.x,y:b.y,threat:Math.round(b.threat),support:Math.round(b.support),workers:safeBases.find(s=>s.id===b.id)?.workers||0})),
  militia:Object.keys(militia).length,workerDefense,squads:Object.fromEntries(activeNames.map(n=>[n,S.squads[n]])),predictions:S.predictions,stats:S.stats};
sevenHandleChat(chat, objective, sevenCommanderReports);
if(C.debug&&now-S.lastDebug>=C.debugInterval) { console.log('[Venibot] '+JSON.stringify(S.debug)); S.lastDebug=now; }
// Bound histories and remove dead-unit bookkeeping; investment records remain for loss auditing.
for(const table of [S.jobs,S.jobMines,S.orders]) Object.keys(table).forEach(k=>{if(!byID[k])delete table[k];});

// The outpost controller already gave the Archers their orders. Field micro
// would override them between updates and kite away from the tower.
// After losing a natural, leave the retake force free to disengage.
if(defendOutpost && outpost && !S.retakeNatural) return;

// Use the same reload step and screen geometry for escorts and assigned guards.
function defensiveStep(a,close,enemies,screen,workerScreen,marchingToNatural) {
  let exposedArcher=a.type==='Archer'&&a.ready>8&&close&&P.edge(a,close)<2;
  if(exposedArcher&&workerScreen) {
    // A worker on the opposite side of the squad cannot block this Wolf.
    const length=Math.max(0.01,dist(a,close)),dx=(close.x-a.x)/length,dy=(close.y-a.y)/length;
    exposedArcher=!screen.some(w=>{
      const x=w.x-a.x,y=w.y-a.y,along=x*dx+y*dy;
      return along>0&&along<length&&Math.abs(y*dx-x*dy)<1.5;
    });
    if(exposedArcher) S.stats.exposedArcherSteps=(S.stats.exposedArcherSteps||0)+1;
  }
  if(close&&((a.minRange&&P.edge(a,close)<a.minRange+1)||exposedArcher)) {
    const d=Math.max(0.1,dist(a,close));
    let step={x:a.x+(a.x-close.x)/d*3,y:a.y+(a.y-close.y)/d*3};
    if(exposedArcher && marchingToNatural && close.type==='Wolf') {
      const helpers=screen.filter(w=>dist(a,w)<12);
      helpers.sort((left,right)=>dist(a,left)-dist(a,right)||left.id-right.id);
      if(helpers.length) {
        const dx=(a.x-close.x)/d,dy=(a.y-close.y)/d;
        const side=(helpers[0].x-a.x)*(-dy)+(helpers[0].y-a.y)*dx>=0?1:-1;
        const flank={x:a.x+dx-2.8*dy*side,y:a.y+dy+2.8*dx*side};
        if(dist(flank,helpers[0])+1<dist(step,helpers[0]) &&
            scope.positionIsPathable(Math.ceil(flank.x),Math.ceil(flank.y)) &&
            !enemies.some(e=>e.type==='Wolf' && dist(flank,e)<Math.min(2.5,dist(a,e)))) step=flank;
      }
    }
    return step;
  }
  return null;
}

function staffNaturalScreen() {
  if(openingCastle && !S.naturalCrew) S.naturalCrew={castle:openingCastle.id,workers:[]};
  const crew=S.naturalCrew;
  if(!crew) return;
  const site=bases.find(b=>b.id===crew.castle);
  if(!site) { delete S.naturalCrew; return; }
  if(!site.finished) {
    const selected=Object.entries(S.assetDefence).filter(([enemy])=>
      visible.some(e=>e.id===Number(enemy) && dist(e,site)<18)).flatMap(([,plan])=>plan.fighters);
    if(workerDefense?.at==='natural' || workerDefense?.at==='escort') selected.push(...Object.keys(militia).map(Number));
    crew.workers=crew.workers.filter(w=>byID[w]);
    for(const wid of selected) if(wid!==S.repairs[site.id]?.worker && !crew.workers.includes(wid) && crew.workers.length<selected.length) crew.workers.push(wid);
  }
  const waiting=[];
  for(const wid of crew.workers) {
    const w=byID[wid];
    if(!w || committed[wid]) continue;
    if(castleContact && !site.finished && !usedWorkers[wid]) coverFoundation(w,castleContact);
    if(castleScreeners.has(wid)) {militia[wid]=true;continue;}
    if(usedWorkers[wid] || militia[wid] || contactMine(w) || /^Build |^Repair$/.test(w.getCurrentOrderName()||'')) {
      if(site.finished && site.mine) waiting.push(wid);
      continue;
    }
    if(site.finished && site.mine) {
      scope.order('Mine',[w],{unit:site.mine});
      S.jobs[wid]=site.id; S.jobMines[wid]=id(site.mine);
    } else {
      // Hold the approach on the home side of the foundation, within Archer cover.
      const length=Math.max(1,dist(home,site));
      const point={x:site.x+4*(home.x-site.x)/length,y:site.y+4*(home.y-site.y)/length};
      move(w,point,'AMove');
      militia[wid]=true;
    }
    usedWorkers[wid]=true;
  }
  crew.covering=[...castleScreeners];
  if(site.finished) {
    if(waiting.length) crew.workers=waiting;
    else delete S.naturalCrew;
  }
}

function holdArcherScreen(){
  const distanceToBows=e=>Math.min(...screenBows.map(u=>dist(pos(u),e)));
  const foe=screenWolves.slice().sort((a,b)=>distanceToBows(a)-distanceToBows(b)||a.id-b.id)[0];
  if(groupWallDefense)return;
  if(foe){
    const bow=screenBows.slice().sort((a,b)=>dist(pos(a),foe)-dist(pos(b),foe)||byId(a,b))[0];
    const selected=new Set(Object.entries(S.assetDefence)
      .filter(([foe])=>screenWolves.some(e=>e.id===Number(foe))).flatMap(([,plan])=>plan.fighters));
    if(workerDefense && screenWolves.some(e=>e.id===workerDefense.target)){
      for(const wid of Object.keys(militia))selected.add(Number(wid));
    }
    let vacancies=selected.size-Object.keys(committed).length;
    for(const wid of selected){
      if(vacancies<=0)break;
      const w=byID[wid];
      if(committed[wid] || S.arrivedScreen[wid] || !w || w.getCurrentHP()<w.getEffectiveValue('hp') || reachedScreenBow(w,bow) || /^Build |^Repair$/.test(w.getCurrentOrderName()||'') ||
        Object.values(S.repairs).some(r=>r.worker===wid))continue;
      committed[wid]=id(bow);
      vacancies--;
      delete S.workerScreenOrders?.[wid];
    }
  }
  for(const wid of Object.keys(committed)){
    const w=byID[wid],p=pos(w),bow=byID[committed[wid]];
    usedWorkers[wid]=true;
    militia[wid]=true;
    if(!foe){
      if(w.getCurrentOrderName()!=='Hold Position')scope.order('Hold Position',[w]);
      continue;
    }

    const back=pos(bow),length=Math.max(.1,dist(back,foe)),step=Math.min(2,length/2)/length;
    const point=reachableFrom(w,back.x+(foe.x-back.x)*step,back.y+(foe.y-back.y)*step);
    if(point && dist(p,point)>.7)scope.order('Move',[w],point);
    else if(w.getCurrentOrderName()!=='Hold Position')scope.order('Hold Position',[w]);
  }
}

function directGuardArchers(militia,defence) {
  const helpers=workers.filter(w=>militia[id(w)] || defence.assisting.has(id(w))).map(w=>ownSnapshots[id(w)]);
  for(const {a,target,victim,contact,point,stalled} of defence.archers) {
    const screen=helpers.filter(w=>dist(w,point)<12);
    const close=contact.filter(e=>!e.flying && e.range<a.range && e.damage>0)
      .sort((l,r)=>dist(a,l)-dist(a,r)||l.id-r.id)[0];
    // Compare fighting here with regrouping behind Workers. A reload step
    // belongs to the selected kiting plan, even when an enemy is very close.
    const decision=S.guardForecasts[a.id];
    if(decision){
      const u=byID[a.id];
      if(decision.point && dist(a,decision.point)>0.75 && !((decision.choice==='kite' || decision.choice==='meet') && P.canFireWhileRegrouping(a,target,0,contact))) move(u,decision.point);
      else if(stalled && P.edge(a,target)>a.range) move(u,target);
      else order('Attack',[u],{unit:victim},2);
      continue;
    }
    const step=defensiveStep(a,close,contact,screen,screen.length>0,true);
    const u=byID[a.id];
    if(step && dist(step,point)<=Math.max(12,dist(a,point))) move(u,step);
    else if(stalled && P.edge(a,target)>a.range) move(u,target);
    else order('Attack',[u],{unit:victim},2);
  }
}

// Reserve defenders before mining. An expanding opening may also need escort cover.
function defendWorkers(openingCastle) {
  const militia=homeDefense.militia;
  if(defence.handled.size && visible.every(e=>e.building || e.flying || !e.damage || defence.handled.has(e.id))) return {militia,workerDefense:null};
  // A forward builder is observable before its Barracks produces a combat unit.
  const proxySite=enemyBuildings.find(b=>['Barracks','Wolves Den'].includes(b.getTypeName()) &&
    b.isUnderConstruction() && bases.some(base=>base.finished&&dist(pos(b),base)<30));
  if(!raided && proxySite && !visible.some(e=>!e.building&&e.type!=='Worker'&&e.damage>0&&dist(e,pos(proxySite))<12)) {
    const target=enemyWrappers.find(e=>e.getTypeName()==='Worker'&&dist(pos(e),pos(proxySite))<6)||proxySite;
    const crew=workers.filter(w=>!usedWorkers[id(w)]&&id(w)!==S.scoutId&&dist(pos(w),pos(proxySite))<29 &&
      !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && !Object.values(S.repairs).some(r=>r.worker===id(w)) &&
      w.getCurrentHP()>w.getEffectiveValue('hp')*0.65).sort((a,b)=>dist(pos(a),pos(target))-dist(pos(b),pos(target))||id(a)-id(b));
    for(const w of crew.slice(0,Math.min(5,Math.floor(workers.length/2)))) {
      order('Attack',[w],{unit:target},2); militia[id(w)]=true;
    }
  }
  const naturalContact=bases.find(b=>(b===openingCastle || (b.id===S.naturalId && now<S.naturalHold?.until)) &&
    visible.some(e=>!e.building&&!e.flying&&e.type!=='Worker'&&e.damage>0&&dist(e,b)<11));
  // Wolves can intercept the reinforcements between Castles, outside both defense radii.
  const marchContact=(openingCastle || S.pending.Castle || now<S.naturalHold?.until) &&
    army.find(u=>S.assignment[id(u)]==='escort' && visible.some(e=>e.type==='Wolf'&&dist(e,pos(u))<7));

  const groundContacts=visible.filter(e=>!e.building && !e.flying && e.damage>0 && e.type!=='Wolf' && !defence.handled.has(e.id) && !cageTargets.has(e.id));
  return respondToRaids(groundContacts,militia,{
    marchContact,naturalContact,raided,managed:defence.managedWorkers,
    attack:(w,target)=>order('Attack',[w],{unit:target},2)
  });
}

// A group in contact starts a defense. Keep covering the site while stragglers remain.
function respondToRaids(groundContacts,militia,{marchContact,naturalContact,raided,managed,eligible,attack}){
  const protectNatural=!!(marchContact || naturalContact);
  const localRaids=[];
  for(const base of bases) {
    const nearby=groundContacts.filter(e=>dist(e,base)<16);
    if(!nearby.length) continue;
    const assets=observations.filter(u=>(u.type==='Worker'||u.building) && dist(u,base)<14);
    if((nearby.length>=3 || S.defendingBase===base.id) &&
      nearby.some(e=>assets.some(u=>P.edge(e,u)<=Math.max(5,e.range)))) {
      localRaids.push({base,contacts:nearby,power:nearby.reduce((sum,e)=>sum+P.power(e),0)});
    }
  }
  localRaids.sort((a,b)=>b.power-a.power || a.base.id-b.base.id);
  // Preserve the existing escort and raid response when it already covers the fight.
  const coveredRaid=raided && groundContacts.some(e=>dist(e,raided)<11);
  const localRaid=protectNatural || coveredRaid ? null : localRaids[0];
  S.defendingBase=localRaid?.base.id;
  const defendedSite=localRaid?.base || (marchContact?{...pos(marchContact),support:0}:naturalContact || raided);
  let workerDefense=null;
  if(defendedSite) {
    const intruders=localRaid?.contacts || groundContacts.filter(e=>dist(e,defendedSite)<11);
    const defenders=own.filter(u=>u.getTypeName()!=='Worker' && ownSnapshots[id(u)].damage>0);
    const guards=defenders.filter(u=>dist(pos(u),defendedSite)<12).reduce((p,u)=>p+P.power(ownSnapshots[id(u)]),0);
    const deficit=intruders.reduce((p,e)=>p+P.power(e),0)*1.35-guards-defendedSite.support;
    const inContact=localRaid || protectNatural || intruders.some(e=>dist(e,defendedSite)<6 || workers.concat(defenders).some(u=>dist(pos(u),e)<5));
    if(inContact && deficit>0 && intruders.length) {
      intruders.sort((a,b)=>a.hp/a.maxHP-b.hp/b.maxHP||dist(a,defendedSite)-dist(b,defendedSite)||a.id-b.id);
      const target=enemyWrappers.find(e=>id(e)===intruders[0].id);
      // The starting mineral line can be across the natural from the fight.
      const homeMine=bases.find(b=>b.finished && dist(b,home)<5)?.mine;
      const canJoin=w=>(!eligible||eligible.has(id(w))) && !managed?.has(id(w)) && (dist(pos(w),defendedSite)<(protectNatural?28:13) ||
        (protectNatural && dist(pos(w),defendedSite)<42 &&
          ((homeMine && dist(pos(w),pos(homeMine))<10) || w.getCurrentOrderName()==='Attack')));
      const pull=workers.filter(w=>!militia[id(w)] && !usedWorkers[id(w)] && id(w)!==S.scoutId && canJoin(w) &&
        !Object.values(S.repairs).some(r=>r.worker===id(w)) && !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') &&
        (localRaid || w.getCurrentHP()>w.getEffectiveValue('hp')*0.65)).sort((a,b)=>dist(pos(a),intruders[0])-dist(pos(b),intruders[0])||id(a)-id(b));
      let covered=0, pulled=0;
      // When a group reaches the economy, match the uncovered threat even if the mine must pause.
      const available=localRaid ? pull : pull.slice(0,Math.min(8,Math.max(0,workers.length-4)));
      // Finish construction later if every available miner together is still outmatched.
      if(localRaid && pull.reduce((sum,w)=>sum+P.power(ownSnapshots[id(w)]),0)<deficit) {
        available.push(...workers.filter(w=>id(w)!==S.scoutId && !S.evacuatingWorkers?.[id(w)] && !militia[id(w)] && canJoin(w) && !pull.includes(w)));
      }
      for(const w of available) {
        if((covered>=deficit) || !target) break;
        // In a crowded fight, hit someone within reach before walking around the crowd.
        const adjacent=localRaid && intruders.find(e=>P.edge(ownSnapshots[id(w)],e)<=ownSnapshots[id(w)].range);
        const victim=adjacent ? enemyWrappers.find(e=>id(e)===adjacent.id) : target;
        attack(w,victim); militia[id(w)]=true; covered+=P.power(ownSnapshots[id(w)]); pulled++;
      }
      workerDefense={at:marchContact?'escort':naturalContact?'natural':'base',target:intruders[0].id,x:defendedSite.x,y:defendedSite.y,
        intruders:intruders.length,guards,support:defendedSite.support,deficit,pulled,covered};
    }
  }
  return {militia,workerDefense};
}

// Carry the attack through contact while leaving workers, base guards and wall seats to their owners.
function runFieldMicro(claimed){
  const squad=mainMembers.filter(u=>!committed[id(u)] && !S.wallSeats[id(u)] && !assetGuards.has(id(u)) && !S.incomingFire?.responders?.has(id(u)));
  // When the commander reallocates a fighting Archer, cover the withdrawal of its
  // squad while the same enemies are still within reach of the new assignment.
  const previous=S.fieldMicro?.rangedContact;
  if(previous){
    const known=new Set(previous.enemies);
    const engaged=visible.filter(e=>known.has(e.id) && e.damage>0 && !e.building);
    for(const u of army){
      const key=id(u),role=desired[key];
      if(!previous.bows.has(key) || committed[key] || S.wallSeats[key] || assetGuards.has(key) || S.incomingFire?.responders?.has(key))continue;
      if(role!=='reserve' && !role?.startsWith('defend:'))continue;
      const base=role==='reserve'?null:bases.find(b=>'defend:'+b.id===role);
      if(base && base.threats.some(e=>!e.lastPositionCleared && !known.has(e.id)))continue;
      if(engaged.some(e=>dist(e,pos(u))<=u.getEffectiveValue('range')+5))squad.push(u);
    }
  }
  if(!S.fieldMicro && (!S.launched || squad.length<12))return;
  if(!squad.length){delete S.fieldMicro;return;}
  const contact=visible.some(e=>e.damage>0 && !e.building && squad.some(u=>dist(pos(u),e)<18));
  if(!contact && !S.fieldMicro)return;
  const state=S.fieldMicro || (S.fieldMicro={seen:now,history:[],impacts:[],observations:{}});
  if(contact)state.seen=now;
  if(now-state.seen>12){delete S.fieldMicro;return;}
  if(claimed)for(const u of squad)claimed.add(id(u));
  controlFieldUnits(squad,state);
  return true;
}
// Step under exposed Dragons during reloads. Kite together when ground
// units screen them, including new contacts outside the skirmish ID set.
function dragonVolley(units,live,foes,rocks,tick,mode){
  if(rocks.length || !live.some(e=>e.u.getTypeName()==='Dragon'))return;
  const bows=units.filter(u=>u.getTypeName()==='Archer');
  if(bows.length<2)return;
  const line=bows.map(u=>({...pos(u),reach:u.getEffectiveValue('range')+u.getEffectiveValue('radius')}));
  const dragons=live.filter(e=>e.u.getTypeName()==='Dragon' && line.some(a=>dist(a,e)<=a.reach+e.radius+2));
  if(!dragons.length)return;
  const guards=[];
  for(const u of foes){
    if(u.getFieldValue('isFlying') || !visibleEnemy(u,tick) || !(u.getEffectiveValue('dmg')>0))continue;
    const p=pos(u),reach=Math.max(9,u.getEffectiveValue('range')+3);
    if(dragons.some(e=>dist(e,p)<=reach)||line.some(a=>dist(a,p)<=reach))guards.push(u);
  }
  // Estimate the damage we can remove with four concentrated volleys.
  // Count only nearby bows, using current upgrades and visible Dragon HP.
  function kite(){
    const armor=bows[0].getEffectiveValue('armor');
    const pressure=u=>Math.max(1,u.getEffectiveValue('dmg')-armor)/Math.max(1,u.getEffectiveValue('weaponCooldown'));
    const ground=guards.reduce((sum,u)=>sum+pressure(u),0);
    const dragonArmor=dragons[0].u.getEffectiveValue('armor');
    let damage=0;
    for(let i=0;i<line.length;i++){
      if(dragons.some(e=>dist(line[i],e)<=line[i].reach+e.radius+2))
        damage+=Math.max(1,bows[i].getEffectiveValue('dmg')-dragonArmor);
    }
    const hp=dragons.reduce((sum,e)=>sum+e.hp,0);
    const air=dragons.reduce((sum,e)=>sum+pressure(e.u),0);
    return ground>air*Math.min(1,4*damage/Math.max(1,hp));
  }
  if(guards.length && kite()){
    const center=scope.getCenterOfUnits(bows),front=scope.getCenterOfUnits(guards);
    const length=Math.max(0.1,dist(center,front));
    const dx=(center.x-front.x)/length,dy=(center.y-front.y)/length;
    // Use one retreat vector and draw the wings back toward the line.
    return (u,a,range,radius,target)=>{
      const age=tick-u.getValue('tickOfLastWeaponFired');
      if(age>=u.getEffectiveValue('weaponCooldown')-2 && target &&
          dist(a,target)<range+radius+target.radius+0.25)return false;
      const step={x:a.x+dx*4+(center.x-a.x)*0.4,y:a.y+dy*4+(center.y-a.y)*0.4};
      if(!scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y)))return false;
      issueMicroOrder(mode,'Move',[u],step);
      return true;
    };
  }
  // Prefer a target many bows can hit and share the damage budget.
  for(const e of dragons){
    e.support=0;e.assigned=0;
    for(const a of line)if(dist(a,e)<=a.reach+e.radius)e.support++;
  }
  dragons.sort((a,b)=>b.support-a.support||a.hp-b.hp||a.key-b.key);
  return (u,a,range,radius)=>{
    let target=null,lead=null;
    for(const e of dragons){
      const gap=dist(a,e)-e.radius-radius;
      if(gap>range+2)continue;
      if(!lead)lead=e;
      if(gap<=range && e.assigned<e.hp){target=e;break;}
    }
    if(!lead)return false;
    const age=tick-u.getValue('tickOfLastWeaponFired');
    const ready=age>=u.getEffectiveValue('weaponCooldown')-2;
    const gap=dist(a,lead);
    if(age>2 && (!ready||!target) && gap>1.6){
      const f=Math.min(1,3.5/gap);
      const step={x:a.x+(lead.x-a.x)*f,y:a.y+(lead.y-a.y)*f};
      if(scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y))){
        issueMicroOrder(mode,'Move',[u],step);
        return true;
      }
    }
    if(!target)return false;
    if(ready)target.assigned+=Math.max(1,u.getEffectiveValue('dmg')-target.u.getEffectiveValue('armor'));
    if(u.getCurrentOrderName()!=='Attack'||u.getValue('targetUnit')?.id!==target.key)
      issueMicroOrder(mode,'Attack',[u],{unit:target.u});
    return true;
  };
}

function controlFieldUnits(squad,state,contactIDs){
  const mode=contactIDs?'skirmish':'field';
  // A short dodge away from a melee unit can cross into a tower's range.
  const towers=contactIDs?memory.filter(e=>e.type==='Watchtower'&&!e.lastPositionCleared):[];
  function act(recordContact=false){
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const units=squad.filter(u=>u.getValue('isAlive'));
    const foes=scope.getUnits({enemyOf:me});
    const enemies=foes.filter(u=>(!contactIDs || contactIDs.has(id(u))) &&
      visibleEnemy(u,tick) && units.some(f=>dist(pos(f),pos(u))<22));
    if(contactIDs && !enemies.length)return;
    const live=enemies.map(u=>({u,key:id(u),...pos(u),air:u.getFieldValue('isFlying'),kind:u.getTypeName(),hp:u.getCurrentHP(),min:u.getEffectiveValue('minRange'),range:u.getEffectiveValue('range'),radius:u.getEffectiveValue('radius')}));
    const siege=enemies.filter(u=>u.getEffectiveValue('minRange')>1);
    const rocks=estimateCatapultImpacts(siege,units,tick,state);
    const volley=dragonVolley(units,live,foes,rocks,tick,mode);
    const threatsAiming=new Map();
    for(const enemy of live){
      const victim=enemy.u.getValue('targetUnit')?.id;
      if(victim==null)continue;
      if(!threatsAiming.has(victim))threatsAiming.set(victim,[]);
      threatsAiming.get(victim).push(enemy);
    }
    const shortestReach=live.reduce((reach,e)=>Math.min(reach,e.range),Infinity);
    if(recordContact){
      state.rangedContact=live.length && !siege.length && shortestReach>=5 ?
        {enemies:live.map(e=>e.key),bows:new Set(units.filter(u=>u.getTypeName()==='Archer').map(id))}:null;
    }
    const claims={};
    const marks=memory.filter(e=>e.minRange>1 && now-e.seen<5 && !e.lastPositionCleared && units.some(f=>dist(pos(f),e)<22));
    const goal=live.length ? scope.getCenterOfUnits(enemies) : marks[0] || enemyTarget;
    // Assign the firing arc in lateral order so opposite wings do not cross.
    let firingArc;
    if(live.length && !siege.length && !rocks.length && units.some(u=>
        u.getTypeName()==='Archer' && shortestReach>=u.getEffectiveValue('range'))){
      const length=Math.max(0.1,dist(goal,home));
      const dx=(goal.x-home.x)/length,dy=(goal.y-home.y)/length;
      const lateral=u=>dx*u.getY()-dy*u.getX();
      const ranks=units.slice().sort((l,r)=>lateral(l)-lateral(r)||id(l)-id(r));
      firingArc=new Map(ranks.map((u,i)=>{
        const angle=((i+0.5)/ranks.length-0.5)*4.8;
        const back=8*directionCos(angle),side=8*directionSin(angle);
        return [id(u),{x:goal.x-dx*back-dy*side,y:goal.y-dy*back+dx*side}];
      }));
    }
    for(const u of units){
      const a=pos(u), key=id(u), gun=u.getTypeName()==='Catapult';
      const range=u.getEffectiveValue('range'), radius=u.getEffectiveValue('radius'), speed=u.getEffectiveValue('movementSpeed');
      let best=Infinity,target=null,nearest=null,near=Infinity;
      for(const e of live){
        const gap=dist(a,e)-radius-e.radius;
        if(e.min<1 && gap-e.range<near){near=gap-e.range;nearest=e;}
        if(e.air && gun)continue;
        if(gun && gap<4.6)continue;
        const assigned=claims[e.key]||0;
        const priority=!gun && e.air && gap<=range+.1 ?
          (e.kind==='Gyrocraft'?9:e.kind==='Airship'?5:0) : 0;
        const score=-priority+Math.max(0,gap-range)*5+Math.max(0,e.hp-assigned)*0.018+(assigned>=e.hp?20:0)+gap*0.15-Math.min(5,e.range)*0.4;
        if(score<best){best=score;target=e;}
      }
      if(gun){
        // A gun under pressure uses its reload to reopen space inside its minimum range.
        if(nearest && near<2 && tick-u.getValue('tickOfLastWeaponFired')<u.getEffectiveValue('weaponCooldown')-8){
          const gap=Math.max(0.1,dist(a,nearest));
          const step={x:a.x+(a.x-nearest.x)*4/gap,y:a.y+(a.y-nearest.y)*4/gap};
          if(scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y))){
            issueMicroOrder(mode,'Move',[u],step);continue;
          }
        }
        const mark=target || marks[0];
        if(mark){
          if(mark.u && mark.min<1)issueMicroOrder(mode,'Attack',[u],{unit:mark.u});
          else issueMicroOrder(mode,'Attack Ground',[u],{x:mark.x,y:mark.y});
          claims[mark.key]=(claims[mark.key]||0)+50;
        }else if(!continuingMarch(u,goal)) issueMicroOrder(mode,'AMove',[u],goal);
        continue;
      }
      if(volley && u.getTypeName()==='Archer' && volley(u,a,range,radius,target))continue;
      const ready=tick-u.getValue('tickOfLastWeaponFired')>=u.getEffectiveValue('weaponCooldown')-2;
      const inRange=target && dist(a,target)<range+radius+target.radius+0.25;
      const local=rocks.filter(r=>dist(a,r)<speed*r.ticksToImpact+r.radius+radius+1);
      const danger=local.some(r=>dist(a,r)<r.radius+radius+0.8);
      // In a ranged exchange only the Archers drawing fire need to give ground.
      // Leave time to settle back onto a target before the bow finishes reloading.
      const rangedLine=target && shortestReach>=range && !siege.length && !rocks.length;
      if(rangedLine && tick-u.getValue('tickOfLastWeaponFired')<u.getEffectiveValue('weaponCooldown')-7 &&
          threatsAiming.get(key)?.some(e=>dist(a,e)<e.range+radius+e.radius+2)){
        const gap=Math.max(0.1,dist(a,nearest));
        const step={x:a.x+(a.x-nearest.x)*4/gap,y:a.y+(a.y-nearest.y)*4/gap};
        if(scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y))){
          issueMicroOrder(mode,'Move',[u],step);continue;
        }
      }
      if(rangedLine && (!inRange || !ready) && !danger){
        const dest=firingArc.get(key);
        if(dist(a,dest)>1 && scope.positionIsPathable(Math.ceil(dest.x),Math.ceil(dest.y))){
          issueMicroOrder(mode,'Move',[u],dest);continue;
        }
      }
      if(target && (rangedLine || (inRange && ready && !danger))){
        claims[target.key]=(claims[target.key]||0)+u.getEffectiveValue('dmg');
        if(u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==target.key)issueMicroOrder(mode,'Attack',[u],{unit:target.u});
        continue;
      }
      let vx=(target||goal).x-a.x,vy=(target||goal).y-a.y;
      if(nearest && near<4 && !ready){
        vx=a.x-nearest.x;vy=a.y-nearest.y;
      }else if(siege.length && target && inRange){
        const x=a.x-goal.x,y=a.y-goal.y;
        vx=-y-0.2*x;vy=x-0.2*y;
      }
      const heading=Math.atan2(vy,vx);
      let choice=null,score=-Infinity;
      for(const diff of [0,0.55,-0.55,1.1,-1.1,1.8,-1.8,3.14]){
        const dx=directionCos(heading+diff),dy=directionSin(heading+diff),q={x:a.x+dx*3.5,y:a.y+dy*3.5};
        if(!scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y)))continue;
        let safety=2;
        for(const r of local){
          const step=Math.min(3.5,speed*Math.max(0,r.ticksToImpact-2));
          safety=Math.min(safety,Math.hypot(a.x+dx*step-r.x,a.y+dy*step-r.y)-radius-r.radius);
        }
        let exposure=0;
        for(const tower of towers)exposure=Math.max(exposure,9-dist(q,tower));
        const value=movementScore(safety*8-Math.abs(diff)-4*exposure);
        // Split tied dodges by unit ID so the whole group does not turn the same way.
        if(value>score || (value===score && diff<0 && key%2===1)){score=value;choice=q;}
      }
      if(choice)issueMicroOrder(mode,'Move',[u],choice);
    }
  }
  act(true);
  for(let ms=100;ms<1000;ms+=100)scope.setTimeout(act,ms);
  return true;
}

// Extend the launched army's playbook to other Archers and Catapults already in contact.
function runEngagementMicro(){
  const claimed=new Set();
  const mainActive=runFieldMicro(claimed);
  const available=army.filter(u=>{
    const key=id(u);
    if(key===S.armyIntel?.id || S.assignment[key]?.startsWith('patrol:') || mainRaiderGuards.has(key) || (assetGuards.has(key) && visible.some(e=>e.flying && e.damage>0)))return false;
    if(claimed.has(key) || committed[key] || S.wallSeats[key] || S.incomingFire?.responders?.has(key))return false;
    return true;
  });
  const engaged=runLocalEngagements(available);
  return mainActive || engaged.size>0;
}

function runLocalEngagements(available){
  const foes=visible.filter(e=>!e.building && e.damage>0);
  const groups=[],engaged=new Set();
  for(const u of available){
    const key=id(u);
    const a=ownSnapshots[key];
    const contacts=foes.filter(e=>{
      if(e.type==='Worker' && !ownSnapshots[e.targetId] && a.targetId!==e.id)return false;
      return P.edge(a,e)<=Math.max(a.range,e.range)+3;
    });
    if(!contacts.length)continue;
    engaged.add(key);
    const enemies=new Set(contacts.map(e=>e.id)),units=[u];
    // Join units facing common targets, keeping separate fights on separate fronts.
    for(let i=groups.length-1;i>=0;i--){
      const group=groups[i];
      if(!contacts.some(e=>group.enemies.has(e.id)))continue;
      units.push(...group.units);
      for(const foe of group.enemies)enemies.add(foe);
      groups.splice(i,1);
    }
    groups.push({units,enemies});
  }
  const previous=S.engagementGroups || [];
  S.engagementGroups=groups.map(group=>{
    group.units.sort(byId);
    const index=previous.findIndex(g=>group.units.some(u=>g.ids.has(id(u))));
    const state=index<0?{history:[],impacts:[],observations:{}}:previous.splice(index,1)[0].state;
    controlFieldUnits(group.units,state,group.enemies);
    return {ids:new Set(group.units.map(id)),state};
  });
  return engaged;
}

if(runEngagementMicro()) return;
// Every member follows the main attack. Once a rock is in flight, evaluate the
// intended path against its landing time and adjust only units in the splash.
function issueMicroOrder(mode,name,units,target){
  if(!combatOrder(name,units,target))return;
  const time=scope.getCurrentGameTimeInSec();
  const metrics=S.stats.microOrders ||= {};
  const tally=metrics[mode] ||= {first:time,last:time,seconds:0,commands:{},firstContacts:[...new Set(visible.map(e=>e.type))]};
  if(!tally.seconds || Math.floor(time)!==Math.floor(tally.last))tally.seconds++;
  tally.last=time;
  tally.commands[name]=(tally.commands[name]||0)+1;
}
function advanceThroughSiege() {
  if (!S.launched) {
    delete S.shotApproach;
    return;
  }
  const squad = army.filter(u => desired[id(u)] === 'main' && !committed[id(u)] &&
    !S.wallSeats[id(u)] && !assetGuards.has(id(u)) && !S.incomingFire?.responders?.has(id(u)));
  if (!squad.length) return;
  const center = scope.getCenterOfUnits(squad);
  const nearby = visible.filter(e=>dist(e,center)<28);
  if (nearby.some(e=>e.type!=='Catapult' && (e.damage>0 || dist(center,e)<15))) return;
  if (!S.shotApproach && !nearby.some(e=>e.type==='Catapult')) return;
  const state = S.shotApproach || (S.shotApproach = {contact:now,moves:{},impacts:[],observations:{},history:[]});
  if (nearby.some(e=>e.type==='Catapult')) state.contact=now;
  if (now-state.contact>6) return;

  const battery=squad.filter(u=>u.getTypeName()==='Catapult').length>=4;
  const claims={};
  const marks=memory.filter(e=>e.type==='Catapult' && now-e.seen<=5 && !e.lastPositionCleared && dist(e,center)<28);
  const fireAt={};
  if (battery) for (const gun of squad.filter(u=>u.getTypeName()==='Catapult')) {
    const a=ownSnapshots[id(gun)];
    const targets=marks.filter(e=>P.edge(a,e)>a.minRange);
    targets.sort((l,r)=>Number(P.edge(a,l)>a.range-.5)-Number(P.edge(a,r)>a.range-.5) ||
      (claims[l.id]||0)-(claims[r.id]||0) || l.hp-r.hp || dist(l,a)-dist(r,a) || l.id-r.id);
    if(targets.length) {
      const e=targets[0]; fireAt[a.id]=e; claims[e.id]=(claims[e.id]||0)+1;
    }
  }

  function react() {
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const units=squad.filter(u=>u.getValue('isAlive'));
    if (!units.length) return;
    const origin=scope.getCenterOfUnits(units);
    const foes=scope.getUnits({enemyOf:me}).filter(w=>visibleEnemy(w,tick)&&dist(pos(w),origin)<28);
    if (foes.some(w=>w.getTypeName()!=='Catapult')) return;
    const rocks=estimateCatapultImpacts(foes,units,tick,state);
    for (const u of units) {
      const a=pos(u), speed=u.getEffectiveValue('movementSpeed'), radius=u.getEffectiveValue('radius');
      const near=foes.map(w=>({w,...pos(w)})).sort((l,r)=>dist(a,l)-dist(a,r)||id(l.w)-id(r.w));
      let dest=enemyTarget, target=null, shell=null;
      if (battery && u.getTypeName()==='Catapult' && fireAt[id(u)]) {
        shell=fireAt[id(u)];
        dest=shell;
      }
      if (near.length && !shell) {
        if (battery && u.getTypeName()==='Archer') {
          const e=near[0], range=Math.max(1,e.w.getEffectiveValue('range')-0.5);
          const length=Math.max(0.01,dist(a,e));
          // Maintain a firing line. Each Archer approaches its own nearest contact.
          dest={x:e.x+(a.x-e.x)*range/length,y:e.y+(a.y-e.y)*range/length};
          if(length<u.getEffectiveValue('range')+1)target=e.w;
        } else if (u.getTypeName()==='Catapult') {
          target=near[0].w;
          dest=near[0];
        } else {
          const cluster=near.filter(e=>dist(e,near[0])<6);
          dest={x:cluster.reduce((v,e)=>v+e.x,0)/cluster.length,y:cluster.reduce((v,e)=>v+e.y,0)/cluster.length};
          if (dist(a,dest)<2.8) target=near[0].w;
        }
      }
      const local=rocks.filter(s=>dist(s,a)<=s.ticksToImpact*speed+s.radius+radius+0.7);
      if (local.length) {
        const clearance=(vx,vy,length)=>{
          let margin=Infinity;
          for (const shot of local) {
            const travel=Math.min(length, Math.max(0,shot.ticksToImpact-2)*speed);
            margin=Math.min(margin,Math.hypot(a.x+vx*travel-shot.x,a.y+vy*travel-shot.y)-shot.radius-radius);
          }
          return margin;
        };
        const length=dist(a,dest), divisor=Math.max(0.001,length);
        if (clearance((dest.x-a.x)/divisor,(dest.y-a.y)/divisor,target||shell?0:length)<0.65) {
          let escape=null,best=-Infinity;
          for (let n=0;n<16;n++) {
            const vx=directionCos(n*Math.PI/8),vy=directionSin(n*Math.PI/8);
            const q={x:a.x+vx*2.5,y:a.y+vy*2.5};
            if (!scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y))) continue;
            const score=movementScore(Math.min(0.9,clearance(vx,vy,2.5))*8-dist(q,dest));
            if (score>best) {best=score;escape=q;}
          }
          if (escape) {dest=escape;target=null;shell=null;}
        }
      }
      const key=id(u);
      if (shell) {
        if(tick%20<5 || u.getCurrentOrderName()!=='Attack Ground')issueMicroOrder("siege",'Attack Ground',[u],{x:shell.x,y:shell.y});
        state.moves[key]=null;
        continue;
      }
      if (target && u.getCurrentOrderName()==='Attack' && u.getValue('targetUnit')?.id===id(target)) continue;
      if (!target && u.getCurrentOrderName()==='Move' && state.moves[key] &&
          dist(state.moves[key],dest)<0.35 && tick%20>4) continue;
      issueMicroOrder("siege",target?'Attack':'Move',[u],target?{unit:target}:dest);
      state.moves[key]=target?null:dest;
    }
  }
  react();
  for (let ms=100;ms<1000;ms+=100) scope.setTimeout(react,ms);
}
advanceThroughSiege();

}
function playBeast(scope){
// Edit this file, run `node tools/seven-barracks/build.cjs`, then reload the custom CPU.
var SEVEN_CONFIG = {
  commander: {
    firstAttackCastles: 3, launchSupply: 110, relaunchHeadroom: 10, retreatFraction: 0.60, releaseAtHardCap: true,
    counterattackWindow: 45, goldPerSupplyDiscount: 50, maxSupplyDiscount: 35, minCounterCombatSupply: 75,
    priority: {
      expand: ['Worker', 'Archer', 'Catapult'],
      grow: ['Worker', 'Catapult', 'Archer'],
      defend: ['Archer', 'Catapult', 'Worker'],
      attack: ['Catapult', 'Archer', 'Worker']
    }
  },
  forceRaiderOpening: false,
  emergencySecondBarracks: false,
  surplusDefenseBarracks: false,
  expansion: {lowMineGold: 1000, openingMiningBases: 3, sustainedMiningBases: 4},
  threeBaseBarracks: 4, fourBaseBarracks: 5, workersPerMine: 11, maxWorkers: 44, workerPriorityFloor: 9,
  archersPerCatapult: 5, housingLeadSeconds: 32, forgeSupply: 80, secondForgeSupply: 110,
  expansionMinWorkers: [0, 10, 20, 30], expansionMinSeconds: [0, 60, 180, 0],
  attackMinArchers: 16, attackMinCatapults: 3, attackMinSeconds: 300, gatherFraction: 0.7,
  threatRadius: 23, defenseMargin: 1.35, emergencyRatio: 1.25,
  reserveFraction: 0.10, reserveMinArmy: 16, assignmentSeconds: 9,
  retreatSurvival: 0.65, reengageSurvival: 0.82, retreatSeconds: 8,
  scoutStart: 65, scoutFrequency: 40, scoutDangerRadius: 9, scoutDuration: 28, expansionScoutDuration: 90,
  memorySeconds: 40, buildingMemorySeconds: 240,
  buildRetrySeconds: 24, stalledBuildSeconds: 5, placementBudget: 240, buildingGap: 2, rampClearance: 2,
  microMilliseconds: 500, predictionInterval: 3, maxPredictionsPerUpdate: 2,
  predictor: {horizonTicks: 100, stepTicks: 5, maxUnits: 36, lossAversion: 1.3, retreatPenalty: 18},
  debug: false, debugInterval: 10
};

// World/memory: wrappers exist only for this update. Buildings require CURRENT vision,
// since getBuildings() alone also returns previously seen buildings under fog.
function visibleEnemy(u,tick) {
  return !u.isNeutral() &&
    (u.getTypeName()==='Watchtower'?towerInSight(scope,u):scope.canSeeField(u.getX(),u.getY())) &&
    (!u.getEffectiveValue('isInvisible') || u.getValue('isDetectedUntil')>=tick);
}
function observeEnemies(){
  const enemyWrappers = scope.getUnits({enemyOf: me}).filter(u => visibleEnemy(u,Math.round(now*20))).sort(byId);
  const enemyBuildings = scope.getBuildings({enemyOf: me}).filter(u => visibleEnemy(u,Math.round(now*20))).sort(byId);
  return {enemyWrappers,enemyBuildings};
}

// Apply sightings after builder tracking has read the previous positions.
function updateEnemyMemory(visible,sightedBuildings=[]){
  const visibleIDs = {};
  visible.forEach(u => { visibleIDs[u.id] = true; S.memory[u.id] = {...u, uncertainty: 0}; });
  for(const b of sightedBuildings)if(b.getTypeId()==='watchtower')
    S.memory[id(b)].completed=!b.isUnderConstruction();
  Object.keys(S.memory).forEach(key => {
    const m = S.memory[key], age = now-m.seen;
    if (!visibleIDs[key] && ((scope.canSeeField(m.x,m.y) && m.building) || age > (m.building ? C.buildingMemorySeconds : C.memorySeconds))) delete S.memory[key];
    else {
      m.uncertainty = age * m.speed;
      if(!visibleIDs[key] && scope.canSeeField(m.x,m.y)) m.lastPositionCleared=true;
    }
  });
  const memory = Object.values(S.memory).sort((a,b) => a.id-b.id);
  return {memory,visibleIDs};
}

// The public unit wrapper exposes weapon-fire ticks and the current order.
// Latch a visible gun's aim once per launch. Later orders cannot redirect it.
function estimateCatapultImpacts(guns,units,tick,state) {
  state.impacts=state.impacts.filter(s=>s.arrival>tick);
  const friends=new Map(units.map(u=>[id(u),u]));
  state.history=state.history.filter(sample=>tick-sample.tick<=30);
  state.history.push({tick,positions:new Map(units.map(u=>[id(u),pos(u)]))});
  const observations={};
  for (const gun of guns) {
    const key=id(gun), fired=gun.getValue('tickOfLastWeaponFired');
    let aim=null;
    if (gun.getCurrentOrderName()==='Attack Ground') {
      const point=gun.getValue('target');
      if (point?.isField) aim={x:point.px,y:point.py};
    } else {
      const victim=friends.get(gun.getValue('targetUnit')?.id);
      if (victim) aim=pos(victim);
    }
    const previous=state.observations[key];
    observations[key]={tick,fired,aim};
    if (fired<tick-30 || fired>tick || previous?.fired===fired) continue;
    let landing=previous && previous.tick===fired ? previous.aim : aim;
    if (landing && gun.getCurrentOrderName()!=='Attack Ground') {
      const sample=state.history.findLast(s=>s.tick<=fired);
      landing=sample?.positions.get(gun.getValue('targetUnit')?.id) || landing;
    }
    const speed=gun.getEffectiveValue('projectileSpeed');
    if (landing && speed>0 && scope.canSeeField(landing.x,landing.y)) {
      if (fired+20*dist(pos(gun),landing)/speed<=tick) continue;
      state.impacts.push({...landing,radius:gun.getEffectiveValue('aoeRadius'),
        arrival:fired+20*dist(pos(gun),landing)/speed});
    }
  }
  state.observations=observations;
  return state.impacts.map(s=>({...s,ticksToImpact:s.arrival-tick}));
}

// The opening check and the ongoing defence use the same visible groups.
// A passing scout or ordinary miners outside our line must not trigger combat.
function workerRushCentre(local,threatened,wrappers){
  const holding = local.filter(e=>wrappers.get(e.id).getCurrentOrderName()==='Hold Position');
  const rushing = local.filter(e=>['Attack','AMove','Hold Position'].includes(wrappers.get(e.id).getCurrentOrderName()));
  return holding.find(e=>holding.filter(other=>dist(e,other)<=3).length>=3) ||
    rushing.find(e=>threatened.has(e.id) && rushing.filter(other=>dist(e,other)<=3).length>=3);
}

function workersAtForwardHouse(houses){
  return houses.some(h=>visible.filter(e=>e.type==='Worker' && dist(e,pos(h))<9).length>=3);
}

// Called before either faction issues orders. OG will allocate the actual crew.
function openingWorkerRush(){
  if(enemyWrappers.length<3)return false;
  const castles=typed('Castle');
  if(castles.length!==1 || castles[0].isUnderConstruction() || id(castles[0])!==S.startingCastleId)return false;
  const enemies=visible.filter(e=>e.type==='Worker' && !e.flying && e.damage>0);
  if(enemies.length<3)return false;
  if(workersAtForwardHouse(typed('House').filter(h=>dist(pos(h),home)>13)))return true;
  const line=workers.filter(w=>id(w)!==S.scoutId &&
    !['Attack','AMove','Hold Position'].includes(w.getCurrentOrderName())).map(w=>P.snapshot(w,now));
  const threatened=new Set(enemies.filter(e=>line.some(w=>P.edge(e,w)<=5)).map(e=>e.id));
  const local=enemies.filter(e=>dist(e,home)<13 || threatened.has(e.id));
  return !!workerRushCentre(local,threatened,new Map(enemyWrappers.map(w=>[id(w),w])));
}

// Track one miner per intruder on the main side of the opening wall.
// Only visible Workers get target orders. Keep looking at the last sighting
// briefly when a builder rounds the corner into fog.
function pursueMainBuilders(){
  const orders=[];
  planBuilderInterception(orders);
  if(orders.length)scope.traceVenibot?.('intercept',orders.map(item=>id(item.worker)).join(','));
  for(const {name,worker,target} of orders)scope.order(name,[worker],target);
}
function planBuilderInterception(orders){
  const old=S.pursuit;
  if(now>=180 || !byID[S.startingCastleId] ||
     enemyBuildings.some(b=>b.getTypeName()==='Watchtower'&&!b.isUnderConstruction()&&dist(pos(b),home)<36)){
    delete S.pursuit;
    return;
  }
  // Remember identities, never hidden positions. An attack order is a common
  // feint on the way to a tower. Leave new combat groups to Worker defence.
  const known=S.mainBuilders||(S.mainBuilders=new Set());
  const intruders=enemyWrappers.filter(u=>u.getTypeName()==='Worker'&&
    // A diver attacking a Catapult already has a dedicated siege escort.
    !(u.getCurrentOrderName()==='Attack'&&byID[u.getValue('targetUnit')?.id]?.getTypeName()==='Catapult')&&
    (known.has(id(u))||!['Attack','AMove','Hold Position'].includes(u.getCurrentOrderName())));
  if(!old&&!intruders.length)return;
  const previous=new Set(Object.values(old||{}).map(last=>last.worker));
  const wall=buildings.filter(b=>['House','Barracks','Wolves Den','Workshop'].includes(b.getTypeName()))
    .map(b=>dist(pos(b),home)).filter(r=>r>13);
  const radius=wall.length?Math.min(...wall):18;
  // A group can split around the wall and start multiple towers in fog.
  // Stay with each runner through the turn, even after the first pad appears.
  const natural=S.naturalOpening?.castle || S.groundBeast?.wall?.castle ||
    S.towerRush?.site?.castle || scope.venibotSelection?.towerSite?.castle;
  const approach=Math.max(radius,natural?dist(home,natural):26);
  const grouped=intruders.filter(e=>dist(pos(e),home)<approach).length>=2 &&
    intruders.some(e=>dist(pos(e),home)<radius);
  const next={},pool=workers.filter(w=>id(w)!==S.scoutId&&w.getCurrentHP()>40&&
    !/^(Build |Repair)/.test(w.getCurrentOrderName())&&(dist(pos(w),home)<14||previous.has(id(w))));
  for(const e of intruders){
    const q=pos(e),key=id(e),prior=old?.[key];
    const leash=grouped||known.has(key)||S.towerRush?approach:radius;
    if(dist(q,home)>leash)continue;
    known.add(key);
    const w=pool.find(w=>prior?.worker===id(w)&&!usedWorkers[id(w)]) ||
      pool.filter(w=>!usedWorkers[id(w)]&&onWalkableField(w))
        .sort((a,b)=>dist(pos(a),q)-dist(pos(b),q)||byId(a,b))[0];
    if(!w)continue;
    usedWorkers[id(w)]=true;
    // At a distant wall the builder can cross our entire sight radius
    // before the miner arrives. Intercept along its last visible heading.
    const prev=S.memory[key];
    let search=q;
    if(prev&&now-prev.seen<=1.1&&dist(q,home)>20&&dist(q,prev)>1){
      const k=10/dist(q,prev);
      const ahead={x:q.x+k*(q.x-prev.x),y:q.y+k*(q.y-prev.y)};
      if(dist(ahead,home)<dist(q,home))search=reachableFrom(w,ahead.x,ahead.y)||q;
    }
    next[key]={worker:id(w),seen:now,q:search,origin:q};
    if(w.getCurrentOrderName()!=='Attack'||w.getValue('targetUnit')?.id!==key)
      orders.push({name:'Attack',worker:w,target:{unit:e}});
  }
  for(const [key,last] of Object.entries(old||{})){
    const w=byID[last.worker];
    if(intruders.some(e=>id(e)===Number(key))||!w||usedWorkers[last.worker]||now-last.seen>14||!pool.includes(w))continue;
    // The builder may have turned after crossing the wall. Sweep one nearby
    // blind spot on the main side, then release the miner even if still in fog.
    const arrived=dist(pos(w),last.q)<2;
    if(arrived){
      if(last.swept)continue;
      let best,score=Infinity;
      for(let dx=-9;dx<=9;dx+=3)for(let dy=-9;dy<=9;dy+=3){
        const x=Math.round(last.q.x)+dx,y=Math.round(last.q.y)+dy;
        if(x<1||y<1||x>scope.getMapWidth()||y>scope.getMapHeight())continue;
        const p={x,y},gap=dist(p,home),walk=dist(p,last.q);
        if(walk>12||gap>Math.min(radius,dist(last.origin,home)+2)||scope.canSeeField(x,y))continue;
        const value=Math.abs(gap-11)+0.3*walk;
        if(value>=score||!scope.positionIsPathable(x,y)||!scope.isReachable(Math.ceil(w.getX()),Math.ceil(w.getY()),x,y))continue;
        best=p;score=value;
      }
      if(!best)continue;
      last.q=best;
      last.swept=true;
    }
    usedWorkers[last.worker]=true;
    next[key]=last;
    if(w.getCurrentOrderName()!=='Move'||now-last.seen<=1||arrived)orders.push({name:'Move',worker:w,target:last.q});
  }
  if(Object.keys(next).length)S.pursuit=next;
  else delete S.pursuit;
}

function counterattackTrade(state, totals, now, raided, window) {
  if (!totals) return 0;
  if (raided) {
    if (state.lastRaid === undefined || now - state.lastRaid > window)
      state.beforeRaid = state.lastTotals || totals;
    state.lastRaid = now;
  }
  state.lastTotals = totals;
  if (!state.beforeRaid || now - state.lastRaid > window) return 0;
  return (totals.killed - state.beforeRaid.killed) - (totals.lost - state.beforeRaid.lost);
}

// Rules run in precedence order on each strategic update. No engine orders here.
function selectCommanderObjective(previous, facts, policy) {
  if(facts.expansionMission) return {objective:'expand',reason:'escort the builder and secure the expansion'};
  if (previous?.objective === 'attack') {
    const peak = Math.max(previous.peak, facts.combatSupply);
    if (facts.combatSupply > 0 && facts.combatSupply >= peak * policy.retreatFraction)
      return {...previous, peak};
  }
  const liveSupply = facts.combatSupply + facts.workerSupply;
  const noCombatRoom = facts.cap - liveSupply < facts.cheapestCombatSupply;
  const firstReady = facts.castles >= policy.firstAttackCastles &&
    (facts.combatSupply >= policy.launchSupply || (policy.releaseAtHardCap && noCombatRoom));
  const nextReady = liveSupply >= facts.cap - policy.relaunchHeadroom;
  const discount = Math.min(policy.maxSupplyDiscount, Math.floor((facts.tradeLead || 0) / policy.goldPerSupplyDiscount));
  const counter = discount > 0 && !facts.homeThreat && facts.combatSupply >= policy.minCounterCombatSupply &&
    (facts.firstAttackSent ? !nextReady && liveSupply >= facts.cap - policy.relaunchHeadroom - discount :
      !firstReady && facts.castles >= policy.firstAttackCastles && facts.combatSupply >= policy.launchSupply - discount);
  const ready = facts.combatSupply > 0 && (counter || (facts.firstAttackSent ? nextReady : firstReady));
  const release = ready && (counter || facts.firstAttackSent || (policy.releaseAtHardCap && (facts.hardCap || noCombatRoom)));
  if (facts.expansionReady && !release) return {objective: 'expand', reason: 'secure the next mining base'};
  if (facts.missingMiners && !release) return {objective: 'grow', reason: 'understaffed mine'};
  if (!facts.firstAttackSent && facts.castles < policy.firstAttackCastles)
    return {objective: 'defend', reason: 'opening'};
  if (!ready || previous?.objective === 'attack') return {objective: 'defend', reason: 'rebuilding army'};
  const reason = counter ? 'won defensive trade' : facts.firstAttackSent ? 'near full live supply' : noCombatRoom ? 'no combat supply space' : 'army ready';
  return {objective: 'attack', reason, peak: facts.combatSupply, advancing: false};
}

// Pure bounded local model. Inputs and outputs are value records, never game objects.
function createSevenPredictor() {
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const edge = (a, b) => Math.max(0, distance(a, b) - a.radius - b.radius);
  const power = u => Math.sqrt(Math.max(0, u.hp * u.damage * 20 / Math.max(1, u.cooldown))) * (u.range > 2 ? 1.1 : 1);
  function snapshot(u, now) {
    const val = k => u.getEffectiveValue(k);
    const type = u.getTypeName();
    const lifesteal = val('lifesteal');
    const bonusTags = u.getFieldValue('dmgModifierAttributes') || [];
    const snakeAirBonus = type === 'Snake' && bonusTags.length === 1 && bonusTags[0] === 'isFlying' &&
      (u.getFieldValue('dmgModifierMultiplier') || [])[0] === 1 &&
      (u.getFieldValue('dmgModifierAddition') || [])[0] === -1.5;
    const lastHit = u.getValue('lastAttackingTick');
    return {
      id: u.getUnitID(), type, x: u.getX(), y: u.getY(), hp: u.getCurrentHP(),
      targetId: u.getValue('targetUnit')?.id,
      airDamageBonus: snakeAirBonus ? u.getFieldValue('dmgModifierAddition')[0] : 0,
      maxHP: val('hp'), regeneration: val('hpRegenerationRate'), lifesteal, damage: val('dmg'), armor: val('armor'), penetration: val('armorPenetration') || 0,
      damageFloor: val('dmgCap') || 1, radius: val('radius') || 0.5,
      range: val('range'), minRange: val('minRange') || 0, speed: (val('movementSpeed') || 0) * 20,
      cooldown: val('weaponCooldown') || 20, delay: val('weaponDelay') || 0,
      windup: lastHit >= Math.round(now * 20) - 1 ? u.getValue('hitCycle') || 0 : 0,
      ready: Math.max(0, (u.getValue('tickOfLastWeaponFired') ?? -999) + (val('weaponCooldown') || 20) - now * 20),
      projectileSpeed: val('projectileSpeed') || 0, splash: val('aoeRadius') || 0,
      seeking: !!val('isHeatSeeking'), friendlyFire: !!val('hitsFriendly'),
      flying: !!val('isFlying'), ground: !!val('canAttackGround'), air: !!val('canAttackFlying'),
      building: !!u.getFieldValue('isBuilding'), cost: val('cost') || 50,
      supported: ['Worker', 'Soldier', 'Archer', 'Wolf', 'Snake', 'Catapult', 'Watchtower', 'Watchtower (detection)', 'Castle', 'House', 'Barracks', 'Workshop', 'Forge'].indexOf(type) >= 0 &&
        (!bonusTags.length || snakeAirBonus) && !val('bouncePower') &&
        !(u.getValue('shields') || []).length && !(u.getValue('modifiers') || []).length && !(u.getFieldValue('modifiers') || []).length &&
        !val('isInvincible') && !val('hitscan') && (!lifesteal || (type === 'Wolf' && lifesteal === 0.01)) && !val('percDmg') && !val('attackConeAngle'),
      seen: now
    };
  }
  // Shared targeting policy: damage dealers first; catapults favour dense ground targets,
  // and reject shots whose impact area currently contains friendlies.
  function target(a, enemies, friends, gapBetween=edge, layout) {
    let best = null, bestScore = -Infinity;
    for (const b of enemies) {
      if (b.hp <= 0 || (b.flying ? !a.air : !a.ground)) continue;
      const d = gapBetween(a, b);
      if (a.minRange && d < a.minRange) continue;
      let score = (b.damage > 0 ? 40 : 0) - d * 3 - b.hp / Math.max(b.maxHP, 1);
      if (a.splash) {
        const hits=layout ? splashAt(a,b,enemies,friends,layout) : splashCount(a,b,enemies,friends);
        if (hits<0) continue;
        score += hits * 12;
      }
      if (d <= a.range) score += 25;
      if (score > bestScore || (score === bestScore && b.id < best.id)) { best = b; bestScore = score; }
    }
    return best;
  }
  function splashCount(a,b,enemies,friends) {
    if (a.friendlyFire) {
      for (const f of friends) if (f.hp>0 && withinRadius(f,b,a.splash+f.radius+0.35)) return -1;
    }
    let hits=0;
    for (const e of enemies) if (e.hp>0 && withinRadius(e,b,a.splash+e.radius)) hits++;
    return hits;
  }
  function splashAt(a,b,enemies,friends,layout) {
    const cache=b.splashCache || (b.splashCache={});
    if (a.friendlyFire) {
      const version=Math.max(b.moved,layout.side[1-b.side]);
      if (cache.friendVersion!==version || cache.friendRadius!==a.splash || cache.friends!==friends) {
        cache.friendVersion=version; cache.friendRadius=a.splash; cache.friends=friends;
        cache.blocked=false;
        for (let i=0;i<friends.length;i++) {
          const f=friends[i];
          if (f.hp>0 && withinRadius(f,b,a.splash+f.radius+0.35)) { cache.blocked=true; break; }
        }
      }
      if (cache.blocked) return -1;
    }
    const version=layout.side[b.side];
    if (cache.enemyVersion!==version || cache.enemyRadius!==a.splash || cache.enemies!==enemies) {
      cache.enemyVersion=version; cache.enemyRadius=a.splash; cache.enemies=enemies;
      let hits=0;
      for(let i=0;i<enemies.length;i++) {
        const e=enemies[i];
        if(e.hp>0 && withinRadius(e,b,a.splash+e.radius)) hits++;
      }
      cache.hits=hits;
    }
    return cache.hits;
  }
  // Reject by bounding box first. Use the original distance comparison near
  // the circle's boundary, where rounded squared distances can disagree.
  function withinRadius(a, b, radius) {
    const x = a.x - b.x, y = a.y - b.y;
    if (Math.abs(x) > radius || Math.abs(y) > radius) return false;
    const squared = x*x + y*y, limit = radius*radius;
    if (!Number.isFinite(limit) || Math.abs(squared-limit) <= 1e-12 * Math.max(1, limit)) return distance(a,b) <= radius;
    return squared < limit;
  }
  function canFireWhileRegrouping(a,foe,tick,enemies) {
    if (!foe || edge(a,foe)>a.range || a.ready-tick>a.delay) return false;
    // An Attack order can stand until the next one-second defense update.
    // Price the volley already aimed at this Archer over that commitment.
    const commitment=Math.max(20,a.delay);
    let incoming=0;
    for(const e of enemies) {
      if(e.hp<=0 || (e.lock?.id ?? e.guardTarget ?? e.targetId)!==a.id ||
          e.ready-tick>commitment || edge(e,a)>e.range+e.speed*commitment/20) continue;
      incoming+=Math.max(e.damageFloor,e.damage-Math.max(0,a.armor-e.penetration));
    }
    return incoming<a.hp;
  }
  // The forecast reads and mutates these fields for every simulated combat step.
  // Guards, miners and buildings arrive with different optional fields. Give the
  // simulation one layout so the hot targeting loop can read them all directly.
  function combatant(u, side) {
    return {
      side, id:u.id, type:u.type, x:u.x, y:u.y, hp:u.hp, maxHP:u.maxHP,
      radius:u.radius, speed:u.speed, flying:u.flying, building:u.building,
      damage:u.damage, air:u.air, ground:u.ground, range:u.range, minRange:u.minRange,
      splash:u.splash, friendlyFire:u.friendlyFire, projectileSpeed:u.projectileSpeed,
      seeking:u.seeking, armor:u.armor, penetration:u.penetration, damageFloor:u.damageFloor,
      airDamageBonus:u.airDamageBonus, lifesteal:u.lifesteal, regeneration:u.regeneration,
      cooldown:u.cooldown, ready:u.ready, delay:u.delay, windup:u.windup || 0, lock:u.lock,
      cost:u.cost, targetId:u.targetId, guardTarget:u.guardTarget, protectedAsset:u.protectedAsset,
      regroupPoint:u.regroupPoint, kiteToScreen:u.kiteToScreen, escapePoint:u.escapePoint,
      workerRole:u.workerRole, workSite:u.workSite, defendWorkSite:u.defendWorkSite,
      lastTarget:null, index:0, moved:0, splashCache:null
    };
  }
  function survivesEveryShot(building, own, enemy, config) {
    if (!building.building || !building.protectedAsset) return true;
    if (!(building.hp>0) || building.regeneration<0 || building.lifesteal<0 ||
        building.regroupPoint || building.escapePoint) return false;
    function damageCeiling(attacker) {
      if (!(attacker.damage>0)) return 0;
      const remaining=config.horizonTicks-Math.max(0,attacker.ready);
      const interval=Math.max(config.stepTicks,attacker.cooldown);
      const shots=Math.max(0,1+Math.floor(remaining/interval+1e-9));
      const base=attacker.damage+(building.flying ? attacker.airDamageBonus || 0 : 0);
      const hit=Math.max(0,base-Math.max(0,building.armor-attacker.penetration),attacker.damageFloor);
      return shots*hit;
    }
    let damage=0;
    for (const attacker of enemy) damage+=damageCeiling(attacker);
    // A non-seeking friendly splash shot is rejected at launch if its
    // impact circle contains a stationary friendly building. Forced targets
    // and seeking projectiles can bypass that guarantee.
    for (const attacker of own) {
      if (attacker.guardTarget || attacker.lock || (attacker.splash && attacker.friendlyFire && attacker.seeking)) {
        damage+=damageCeiling(attacker);
      }
    }
    return Math.min(building.hp,building.maxHP)>damage+1e-7*Math.max(1,damage);
  }
  function simulate(own, enemy, behavior, support, config, terrain, options) {
    const buildingLossOnly=options?.buildingLossOnly, canImprove=options?.canImprove;
    if (buildingLossOnly && own.every(b=>survivesEveryShot(b,own,enemy,config))) return {lostBuilding:false};
    const all = own.map(u => combatant(u, 0)).concat(enemy.map(u => combatant(u, 1)));
    const count=all.length;
    // The planner uses small local fights. Avoid quadratic storage if another
    // caller supplies an unbounded custom roster.
    const cacheSize=count<=64 ? count*count : 0;
    const gaps=new Float64Array(cacheSize), stamps=new Uint32Array(cacheSize);
    const layout={version:1,side:[1,1]};
    for (let i=0;i<count;i++) { all[i].index=i; all[i].moved=layout.version; }
    function cachedGap(a,b) {
      const pair=a.index*count+b.index, stamp=Math.max(a.moved,b.moved);
      if (stamps[pair]!==stamp) {
        const gap=edge(a,b);
        gaps[pair]=gap;
        stamps[pair]=stamp;
      }
      return gaps[pair];
    }
    const gapBetween=cacheSize ? cachedGap : edge;
    const initial = [0, 0];
    all.forEach(u => { initial[u.side] += u.cost * u.hp / u.maxHP; });
    const shots = [];
    let interactions = 0, blocked = false, workerSeconds = 0;
    const dt = config.stepTicks / 20;
    const move = (u, p) => {
      const d = distance(u, p), step = Math.min(d, u.speed * dt);
      if (!d) return;
      const x = u.x + (p.x - u.x) / d * step, y = u.y + (p.y - u.y) / d * step;
      if (!u.flying && terrain && !terrain(u.x, u.y, x, y)) { blocked = true; return; }
      if(x!==u.x || y!==u.y) u.moved=layout.side[u.side]=++layout.version;
      u.x = x;
      u.y = y;
    };
    const hurt = (u, a) => {
      const baseDamage = a.damage + (u.flying ? a.airDamageBonus || 0 : 0);
      const damage = Math.max(baseDamage - Math.max(0, u.armor - a.penetration), a.damageFloor);
      if (a.lifesteal && a.hp > 0) a.hp = Math.min(a.maxHP, a.hp + damage * a.lifesteal);
      const wasAlive=u.hp>0;
      u.hp = Math.max(0, u.hp - damage);
      if (wasAlive!==(u.hp>0)) layout.side[u.side]=++layout.version;
      if (buildingLossOnly && u.hp <= 0 && u.side === 0 && u.building && u.protectedAsset) buildingLost = true;
    };
    let buildingLost = buildingLossOnly && all.some(u => u.hp <= 0 && u.side === 0 && u.building && u.protectedAsset);
    const sides = [[], []], workers = [], structures = [];
    // Bound the best score this forecast can still achieve. Give it every
    // enemy kill, no further friendly damage or time off gold, and full
    // recovery for any survivor that can heal. Deaths cannot be reversed.
    function optimisticOutcome() {
      let value=0, guardLoss=0, lostBuilding=false;
      const deadWorkers=[];
      for (let i=0;i<own.length;i++) {
        const u=all[i];
        if (u.hp>0) {
          const hp=u.regeneration>0 || u.lifesteal>0 ? Math.max(u.maxHP,u.hp) : u.hp;
          value+=u.cost*hp/u.maxHP;
        } else {
          if(u.type==='Worker') deadWorkers.push(u.id);
          if(!u.building && u.type!=='Worker') guardLoss+=u.cost;
          if(u.building && u.protectedAsset) lostBuilding=true;
        }
      }
      return {losses:[initial[0]-value,initial[1]],guardLoss,lostBuilding,deadWorkers,
        workerSeconds,alive:[0,0],archerDamage:0};
    }
    const bounded=canImprove && all.every(u=>u.cost>=0 && u.hp>=0 && u.maxHP>0 &&
      u.damageFloor>=0 && !(u.regeneration<0 || u.lifesteal<0));
    for (let tick = 0; tick < config.horizonTicks; tick += config.stepTicks) {
      if (bounded && tick%40===0 && !canImprove(optimisticOutcome())) return null;
      let pending=0;
      for (let i=0;i<shots.length;i++) {
        const shot=shots[i];
        if (shot.at > tick) { shots[pending++]=shot; continue; }
        if (shot.a.splash) {
          const point = shot.a.seeking ? shot.target : shot.point;
          for (const u of all) {
            interactions++;
            if (u.hp > 0 && (u.side !== shot.a.side || shot.a.friendlyFire) && !u.flying && distance(u, point) <= shot.a.splash + u.radius) hurt(u, shot.a);
          }
        } else if (shot.target.hp > 0) hurt(shot.target, shot.a);
      }
      shots.length=pending;
      if (buildingLost) return {lostBuilding:true};
      let friendlyCount=0, enemyCount=0;
      for (let i=0;i<all.length;i++) {
        const u=all[i];
        if (u.hp>0) {
          if (u.side===0) sides[0][friendlyCount++]=u;
          else sides[1][enemyCount++]=u;
        }
      }
      sides[0].length=friendlyCount;
      sides[1].length=enemyCount;
      let raidTargets = sides[0];
      if (config.protectAssets) {
        if (!sides[1].length && !shots.length) break;
        if (!config.workerPlans || config.prioritiseBuildings) {
          workers.length = structures.length = 0;
          for (const u of sides[0]) {
            if (u.type === 'Worker') workers.push(u);
            if (u.protectedAsset) structures.push(u);
          }
          const assets = config.prioritiseBuildings && structures.length ? structures : workers.length ? workers : structures;
          if (assets.length) raidTargets = assets;
        }
      }
      for (const u of all) {
        if (u.hp <= 0) continue;
        if (u.regeneration || u.hp>u.maxHP) u.hp = Math.min(u.maxHP, u.hp + (u.regeneration || 0) * config.stepTicks);
        if (u.hp<=0) layout.side[u.side]=++layout.version;
        if (u.workerRole && u.workerRole!=='mine') workerSeconds+=dt;
        if (u.regroupPoint) {
          if(distance(u,u.regroupPoint)>0.75){
            const shot=u.kiteToScreen && u.ready-tick<=u.delay && target(u,sides[1],sides[0],gapBetween,layout);
            if(!canFireWhileRegrouping(u,shot,tick,sides[1])){
              move(u,u.regroupPoint); u.windup=0; u.lock=null;
              continue;
            }
            if (options?.compareRegroup) options.firedWhileRegrouping=true;
          }
          else u.regroupPoint=null;
        }
        if (u.escapePoint) {
          move(u,u.escapePoint);
          u.windup=0; u.lock=null;
          continue;
        }
        if (u.workerRole==='mine' || (config.protectAssets && u.damage <= 0)) continue;
        if (u.side === 0 && behavior === 'retreat' && !u.building) { move(u, support); u.windup = 0; u.lock = null; continue; }
        interactions += sides[1-u.side].length;
        const opponents = u.side === 1 ? raidTargets : sides[1];
        // A ranged unit winding up neither moves nor locks if its chosen foe
        // is in range. An in-range damage dealer earns the maximum target
        // priority and a 25-point range bonus; HP can cost it at most one.
        // Thus every out-of-range foe loses, regardless of which in-range
        // foe would win. Recheck the exact choice when the weapon can fire.
        const last=u.lastTarget;
        if (last && !u.guardTarget && !u.lock && !u.defendWorkSite &&
            u.damage>0 && u.range>=1 && (tick<u.ready || u.windup<u.delay) &&
            last.hp>0 && last.damage>0 && last.hp<=last.maxHP && opponents.includes(last)) {
          const gap=gapBetween(u,last);
          // One extra splash victim is worth 12 points, still less than the
          // range bonus. A negative hit count means the shot risks friendly fire.
          if (gap>=u.minRange && gap<=u.range && (!u.splash ||
              splashAt(u,last,opponents,sides[u.side],layout)>=Math.max(0,opponents.length-1))) {
            u.windup+=config.stepTicks;
            continue;
          }
        }
        let t = u.guardTarget && sides[0].find(a=>a.id===u.guardTarget);
        if (!t) t = u.lock && u.lock.hp > 0 ? u.lock : target(u, opponents, sides[u.side],gapBetween,layout);
        u.lastTarget=t;
        // A melee attacker approaching a guard meets a Worker already in its path.
        if (config.workerPlans && u.side===1 && t && t.type!=='Worker' && !t.building && u.range<1 && !u.lock && (!u.guardTarget || config.castleScreen)) {
          const length=distance(u,t);
          if(length>0) for(const w of sides[0]) {
            if(w.workerRole!=='fight' || edge(u,w)>u.range+u.speed*dt) continue;
            const along=((w.x-u.x)*(t.x-u.x)+(w.y-u.y)*(t.y-u.y))/length;
            const across=Math.abs((w.x-u.x)*(t.y-u.y)-(w.y-u.y)*(t.x-u.x))/length;
            if(along>0 && along<length && across<u.radius+w.radius) {t=w;break;}
          }
        }
        if (!t || u.damage <= 0) continue;
        const d = all[t.index]===t ? gapBetween(u,t) : edge(u,t);
        // Miners join when the raid reaches their work area; they do not
        // accompany a pursuing guard across the map.
        if(u.defendWorkSite && edge(u.defendWorkSite,t)>u.range+3) continue;
        const inRange = d <= u.range && d >= u.minRange;
        if (inRange || u.lock === t) {
          if (inRange && u.range < 1 && tick >= u.ready - u.delay) u.lock = t;
          if (tick >= u.ready && u.windup >= u.delay) {
            if (u.range < 1) hurt(t, u);
            else shots.push({a: u, target: t, point: u.splash && !u.seeking ? {x: t.x, y: t.y} : null, at: tick + Math.max(config.stepTicks, u.projectileSpeed ? distance(u, t) / u.projectileSpeed * 20 : 0)});
            u.lock = null;
            u.ready = tick + u.cooldown;
          }
          u.windup += config.stepTicks;
        } else {
          u.windup = 0;
          if (!u.building && (u.side === 1 || behavior === 'approach')) move(u, t);
        }
      }
    }
    if (buildingLossOnly) return {lostBuilding:buildingLost || all.some(u => u.side === 0 && u.protectedAsset && u.building && u.hp <= 0)};
    const value = [0, 0], alive = [0, 0];
    for(const u of all) {
      if(u.hp>0 && u.workSite && u.workerRole!=='mine' && u.speed>0) workerSeconds+=distance(u,u.workSite)/u.speed;
    }
    all.forEach(u => { value[u.side] += u.cost * u.hp / u.maxHP; if (u.hp > 0) alive[u.side]++; });
    const losses = initial.map((v, i) => v - value[i]);
    const position = all.filter(u => u.side === 0 && u.hp > 0 && !u.building).reduce((v, u) => v + distance(u, support), 0) / Math.max(1, alive[0]);
    const casualties = config.protectAssets ? {guardLoss:all.reduce((loss,u)=>loss+(u.side===0 && u.hp<=0 && !u.building && u.type!=='Worker'?u.cost:0),0),
      archerDamage:own.reduce((loss,u,i)=>loss+(u.type==='Archer'?Math.max(0,u.hp-all[i].hp)*u.cost/u.maxHP:0),0),
      enemyDeathsValue:all.reduce((loss,u)=>loss+(u.side===1 && u.hp<=0?u.cost:0),0),
      deadWorkers:all.filter(u=>u.side===0 && u.type==='Worker' && u.hp<=0).map(u=>u.id),
      lostBuilding:all.some(u=>u.side===0 && u.protectedAsset && u.building && u.hp<=0)} : {};
    return {behavior, losses, alive, blocked, workerSeconds, ...casualties, survival: initial[0] ? value[0] / initial[0] : 0, position,
      score: losses[1] - losses[0] * config.lossAversion - (behavior === 'retreat' ? config.retreatPenalty : 0), interactions};
  }
  function evaluate(own, enemy, support, config, terrainSafe, terrain) {
    const unsupported=own.slice(0,config.maxUnits).concat(enemy.slice(0,Math.max(0,config.maxUnits-own.length))).filter(u=>!u.supported);
    const terrainEstimate = terrain && own.length+enemy.length<=config.maxUnits && enemy.some(u => u.type === 'Wolf');
    if ((!terrainSafe && !terrainEstimate) || own.length + enemy.length > config.maxUnits || unsupported.length) {
      return {trusted: false, reason: 'terrain, unsupported mechanics or unit budget', outcomes: [], choice: 'hold',
        rejectedFor:{terrain:!terrainSafe,entities:own.length+enemy.length,overBudget:own.length+enemy.length>config.maxUnits,
          sampledUnsupportedTypes:[...new Set(unsupported.map(u=>u.type))].sort()}};
    }
    const outcomes = ['hold', 'approach', 'retreat'].map(b => simulate(own, enemy, b, support, config, terrainEstimate ? terrain : null));
    if (terrainEstimate && (!terrainSafe || outcomes.some(o=>o.blocked))) return {trusted:false,actionReliable:false,choice:'hold',outcomes,
      reason:'terrain limits pursuit and escape; conditional losses only',
      rejectedFor:{terrain:true,entities:own.length+enemy.length,overBudget:false,sampledUnsupportedTypes:[]}};
    const ranked = outcomes.slice().sort((a,b) => b.score-a.score || ['hold','approach','retreat'].indexOf(a.behavior)-['hold','approach','retreat'].indexOf(b.behavior));
    const closePursuit=own.some(a=>a.minRange>0 && enemy.some(e=>!e.building&&e.damage>0&&e.speed>=a.speed&&edge(a,e)<a.minRange+1));
    const uncertainImpact=own.some(a=>a.splash>0&&!a.seeking&&a.projectileSpeed>0&&enemy.some(e=>
      !e.building&&edge(a,e)<=a.range+2 && e.speed*distance(a,e)/a.projectileSpeed>a.splash+e.radius));
    const tower=enemy.some(e=>e.building&&e.damage>0);
    const choice=ranked[0].behavior;
    const screen = enemy.some(e=>e.type==='Wolf') && own.some(u=>u.type==='Worker') && own.some(u=>u.range>2);
    // A single Archer hit on another Archer is six gold-equivalent HP. Differences
    // inside that resolution cannot distinguish orders for these short ranged fights.
    const rangedContact=own.concat(enemy).some(u=>u.type==='Snake');
    const indistinguishable=rangedContact && ranked[0].score-ranked[1].score<=6;
    const uncertain=indistinguishable || screen || (choice==='retreat'?closePursuit:uncertainImpact);
    return {trusted:true,actionReliable:!uncertain,reason:uncertain?
      (indistinguishable?'leading forecasts within one Archer hit':screen?'Worker contact and screening depend on collision':closePursuit&&choice==='retreat'?'close pursuit limits escape forecast':tower?'splash movement near tower support':'mobile targets can leave fixed splash'):
      'bounded local damage / survival forecast',outcomes,choice};
  }
  function contactTerrainSafe(scope,center,enemies) {
    const height=(x,y)=>scope.getHeightLevel(Math.ceil(x),Math.ceil(y));
    const level=height(center.x,center.y);
    return enemies.every(e=>height(e.x,e.y)===level && [0.25,0.5,0.75].every(t=>{
      const x=Math.ceil(center.x+(e.x-center.x)*t), y=Math.ceil(center.y+(e.y-center.y)*t);
      return scope.positionIsPathable(x,y) && scope.getHeightLevel(x,y)===level;
    }));
  }
  // Bounded steps are smaller than a tile for the standard ground roster. Sample both
  // corner cells to avoid walking through a diagonally blocked gap.
  function groundSteps(scope) {
    const tiles = new Map();
    function tile(x,y) {
      x=Math.ceil(x); y=Math.ceil(y);
      const key=x+','+y;
      if (!tiles.has(key)) tiles.set(key, scope.positionIsPathable(x,y) ? scope.getHeightLevel(x,y) : null);
      return tiles.get(key);
    }
    return (x,y,nx,ny) => {
      const h=tile(x,y);
      return Math.abs(nx-x)<=1 && Math.abs(ny-y)<=1 && h!==null && Number.isInteger(h) && tile(nx,ny)===h && tile(x,ny)===h && tile(nx,y)===h;
    };
  }
  return {contactTerrainSafe, groundSteps, snapshot, target, simulate, evaluate, power, distance, edge, canFireWhileRegrouping};
}

// Scope uses one-based tiles. A diagonal requires both orthogonal steps,
// so cardinal flood fill preserves the same ground connectivity.
function perimeter(x,y,w,h,visit){
  for(let i=x;i<x+w;i++){visit(i,y-1);visit(i,y+h);}
  for(let j=y;j<y+h;j++){visit(x-1,j);visit(x+w,j);}
}

function keepsPassage(q,type){
  const w=scope.getTypeFieldValue(type,'sizeX')||scope.getTypeFieldValue(type,'size');
  const h=scope.getTypeFieldValue(type,'sizeY')||w;
  const {x,y}=q;
  const stride=(scope.seven?.mapIntel?.width ?? scope.getMapWidth())+2;
  const edges=new Set();
  perimeter(x,y,w,h,(i,j)=>{
    if(scope.positionIsPathable(i,j))edges.add(j*stride+i);
  });
  if(!edges.size)return false;
  // Keep a local route around the proposed footprint. A distant detour
  // outside the base is a poor substitute for an open exit.
  const queue=[edges.values().next().value],seen=new Set(queue);
  for(let k=0;k<queue.length;k++){
    const p=queue[k];
    edges.delete(p);
    if(!edges.size)return true;
    for(const n of [p-1,p+1,p-stride,p+stride]){
      if(seen.has(n))continue;
      seen.add(n);
      const i=n%stride,j=Math.floor(n/stride);
      if(i<x-8||i>=x+w+8||j<y-8||j>=y+h+8)continue;
      if(i>=x&&i<x+w&&j>=y&&j<y+h)continue;
      if(scope.positionIsPathable(i,j))queue.push(n);
    }
  }
  return false;
}

// Only clear an observed destructible obstruction joining the two areas.
// Never select a resource, friendly structure or unrelated neutral.
let neutralGates;
function neutralBetween(u,point){
  const from=scope.getAreaCode(Math.ceil(u.getX()),Math.ceil(u.getY()));
  const x=Math.ceil(point.x),y=Math.ceil(point.y);
  if(from<0 || scope.getAreaCode(x,y)===from)return;
  if(!neutralGates){
    neutralGates=[];
    for(const b of scope.getBuildings()){
      if(!b.isNeutral() || b.getTypeName()==='Goldmine' || b.getFieldValue('startGold') ||
        !scope.canSeeField(b.getX(),b.getY()) || !b.getValue('isAlive') ||
        b.getEffectiveValue('isInvincible'))continue;
      const p=b.getBuildPosition(),w=b.getFieldValue('sizeX')||b.getFieldValue('size');
      const areas=new Set();
      perimeter(p.x,p.y,w,b.getFieldValue('sizeY')||w,(i,j)=>{
        const a=scope.getAreaCode(i,j);
        if(a>=0)areas.add(a);
      });
      if(areas.size>1)neutralGates.push({b,areas});
    }
  }
  if(!neutralGates.length)return;
  // Orders often aim at the center of a Castle. Use its nearest approach.
  let to=scope.getAreaCode(x,y),best=Infinity;
  if(to<0){
    for(let i=x-4;i<=x+4;i++)for(let j=y-4;j<=y+4;j++){
      const a=scope.getAreaCode(i,j),d=(i-x)**2+(j-y)**2;
      if(a>=0 && (d<best || d===best && a===from)){best=d;to=a;}
    }
  }
  if(to<0 || to===from)return;
  return neutralGates.filter(g=>g.areas.has(from)&&g.areas.has(to)).map(g=>g.b)
    .sort((a,b)=>dist(pos(a),pos(u))-dist(pos(b),pos(u))||byId(a,b))[0];
}

function move(u, point, command) {
  if(command==='AMove' && u.getTypeName()!=='Worker' && !u.getFieldValue('isFlying') && u.getEffectiveValue('canAttackGround')){
    const gate=neutralBetween(u,point);
    if(gate){
      order('Attack',[u],{unit:gate},3);
      S.lastGate={time:now,id:id(gate),type:gate.getTypeName()};
      return;
    }
  }
  const p = reachableFrom(u,point.x,point.y);
  if (p) order(command || 'Move',[u],p,3);
}

// Reserve each opponent's main and first expansion even after its mine runs dry.
// Use public starts and terrain only. Attack and reconnaissance still see every mine.
function enemyOpeningMines(scope,starts,home,sites,worker,distance) {
  const blocked=new Set();
  for(const start of starts) {
    const near=sites.filter(p=>distance(p,start)<distance(p,home))
      .sort((a,b)=>distance(a,start)-distance(b,start)||a.id-b.id);
    const choices=near.filter(p=>distance(p,start)>=14);
    for(const p of near)if(distance(p,start)<14)blocked.add(p.id);
    if(!choices.length)continue;
    // Start markers and mines are occupied. Route between nearby walkable tiles.
    const from=worker && scope.getClosestReachableField(Math.ceil(worker.getX()),Math.ceil(worker.getY()),start.x,start.y);
    let best=null,cost=Infinity;
    if(from && distance(from,start)<8)for(const p of choices) {
      if(distance(from,p)>cost+5)continue;
      const to=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
      if(!to||distance(to,p)>=4)continue;
      const walk=scope.getGroundDistance(from.x,from.y,to.x,to.y);
      if(walk>=0 && (walk<cost || (walk===cost && p.id<best.id))){best=p;cost=walk;}
    }
    blocked.add((best||choices[0]).id);
  }
  return blocked;
}
function expansionExclusions() {
  const key=enemyStarts.map(p=>p.x+','+p.y).join(';')+'|'+mines.map(m=>[id(m),m.getX(),m.getY()].join(',')).join(';');
  if(S.expansionLimits?.key===key)return S.expansionLimits.blocked;
  const worker=workers.find(onWalkableField);
  const blocked=enemyOpeningMines(scope,enemyStarts,start,mines.map(m=>({...pos(m),id:id(m)})),worker,dist);
  if(worker)S.expansionLimits={key,blocked};
  return blocked;
}

// Reserve defenders only after actual armed air contact. Use native capabilities,
// since a Mech role can also represent a transport.
function patrolAirRaid(candidates, eligible, assign){
  if(visible.some(e=>e.flying && e.type!=='Bird' && e.type!=='Airship' && e.ground && e.damage>0 &&
    bases.some(b=>b.finished && dist(e,b)<22))) S.lastAirRaid=now;
  if(!(now-S.lastAirRaid<120) || candidates.length<10)return;
  const lines=bases.filter(b=>b.finished && workers.some(w=>dist(pos(w),b)<9));
  const remaining=candidates.filter(u=>eligible(u) && u.getEffectiveValue('canAttackFlying'));
  for(const site of lines.slice(0,Math.floor(candidates.length/4))){
    const name='patrol:'+site.id;
    const guard=remaining.filter(u=>dist(pos(u),site)<32).sort((a,b)=>
      Number(S.assignment[id(b)]===name)-Number(S.assignment[id(a)]===name) ||
      dist(pos(a),site)-dist(pos(b),site)||byId(a,b))[0];
    if(!guard)continue;
    remaining.splice(remaining.indexOf(guard),1);
    assign(guard,site,name);
  }
}

function sevenHandleChat(messages, objective, makeReports) {
  const prefix = 'Venibot P' + me + ' ';
  const announce = () => scope.chatMsg(prefix + 'commander objective set to ' + objective);
  if (S.chatDebug && S.chatObjective !== objective) announce();
  S.chatObjective = objective;
  let reports;
  for (const {text} of messages) {
    const command = text.trim().toLowerCase();
    if (command === 'venibot debug') {
      S.chatDebug = !S.chatDebug;
      scope.chatMsg('Venibot commander debug ' + (S.chatDebug ? 'on' : 'off'));
      if (S.chatDebug) announce();
    } else {
      const match = /^venibot (why|mines|army|spending)$/.exec(command);
      if (!match) continue;
      if (!reports) reports = makeReports();
      for (const line of reports[match[1]]) scope.chatMsg(prefix + match[1] + ': ' + line);
    }
  }
}

function sevenMineReport(minerCounts, goal) {
  const lines=[];
  const seen=new Set();
  for(const base of bases) {
    const mine=base.mine || safeBases.find(b=>b.id===base.id)?.mine ||
      mines.find(m=>dist(base,pos(m))<14 && S.surveyedMines[id(m)]?.gold===0);
    if(!mine || seen.has(id(mine))) continue;
    seen.add(id(mine));
    const gold=S.surveyedMines[id(mine)]?.gold;
    const miners=minerCounts[id(mine)] || 0;
    lines.push('Mine '+mine.getX()+', '+mine.getY()+' — '+(gold===undefined?'gold unknown':gold+' gold')+
      ', '+miners+' assigned miners'+(base.finished?'':' (Castle under construction)'));
  }
  if(!lines.length) lines.push('No active mining line.');
  if(S.pending.Castle) lines.push('Castle ordered at '+S.pending.Castle.x+', '+S.pending.Castle.y+'.');
  else if(goal && !bases.some(b=>!b.finished))
    lines.push('Seeking a mining base. '+healthyMines.size+'/'+miningGoal+' productive mines.');
  return lines;
}

function sevenSpendingReport(priority) {
  const lines=[scope.getGold()+' gold. '+Math.max(0,budget-reserved)+' spendable after orders and reservations.'];
  if(purchases.length) lines.push('Ordered this update: '+purchases.join(', ')+'.');
  if(blocking) lines.push('Build plan: '+blocking+'.');
  if(productionBlock) lines.push(productionBlock);
  else if(!purchases.length) {
    const queues=buildings.filter(b=>!b.isUnderConstruction()).map(b=>b.getUnitTypeNameInProductionQueAt(1)).filter(Boolean);
    if(queues.length) lines.push('In production: '+queues.join(', ')+'.');
    lines.push('Priority order: '+priority.join(' > ')+'.');
  }
  return lines;
}

function sevenCommanderReports() {
  const wave=S.commander;
  let why;
  if(wave.objective==='grow') why='Assign '+missingMiners+' more '+(missingMiners===1?'miner':'miners')+' to reach '+C.workersPerMine+' per mine.';
  else if(wave.objective==='expand') why=S.pending.Castle?'Castle builder en route.':'Survey the next mine and reserve '+cost('Castle')+' gold for its Castle.';
  else if(wave.objective==='attack') why=wave.reason+'. Wave has '+combatSupply+' combat supply. Regroup below '+Math.ceil(wave.peak*C.commander.retreatFraction)+'.';
  else if(wave.reason==='opening') why=done('Castle').length+'/'+C.commander.firstAttackCastles+' finished Castles for the first push.';
  else if(S.firstAttackAt===undefined) why=combatSupply+'/'+C.commander.launchSupply+' live combat supply for the first push.';
  else why=(combatSupply+workers.length*scope.getTypeFieldValue('worker','supply'))+'/'+(cap-C.commander.relaunchHeadroom)+' live supply to launch again.';
  const groups={};
  for(const role of Object.values(S.assignment)) {
    const label=role.startsWith('defend:')?'defending':role;
    groups[label]=(groups[label] || 0)+1;
  }
  const roles=Object.entries(groups).map(([label,n])=>n+' '+label);
  if(army.some(u=>id(u)===S.scoutId)) roles.push('1 scouting');
  const orders=roles.length?[roles.join(', ')+'.']:['No combat units.'];
  if(mainMembers.length) {
    const at=main.objective;
    if(main.state==='gather') orders.push('Gathering at '+Math.round(rally.x)+', '+Math.round(rally.y)+'. '+
      gathered+'/'+reachableMain.length+' reachable main units at rally. Launch requires '+Math.ceil(C.gatherFraction*reachableMain.length)+' gathered.');
    else orders.push('Main squad: '+main.state+' toward '+Math.round(at.x)+', '+Math.round(at.y)+'.');
  }
  return {why:[wave.objective+' — '+why], mines:sevenMineReport(assigned,needMiningBase),
    army:orders, spending:sevenSpendingReport(C.commander.priority[objective])};
}

function sevenRaiderReports() {
  const mine=safeBases[0]?.mine;
  const miners=workers.filter(u=>u.getCurrentOrderName()==='Mine').length;
  const raiders=own.filter(u=>u.getTypeName()==='Raider');
  const orders={};
  for(const u of raiders) {
    const action=u.getCurrentOrderName() || 'idle';
    orders[action]=(orders[action] || 0)+1;
  }
  const unit=S.raiderTransition?'Archer':'Raider';
  const archerCount=own.filter(u=>u.getTypeName()==='Archer').length;
  return {why:['Raiders — one-base opening. '+(S.raiderTransition?'Producing Archers after seeing '+S.raiderTransition.type+'. ':'')+workers.length+'/12 Workers, '+done('Barracks').length+'/2 finished Barracks.'],
    mines:sevenMineReport(mine?{[id(mine)]:miners}:{},false),
    army:[raiders.length+' Raiders. '+(S.raiderTransition?archerCount+' Archers. ':'')+Object.entries(orders).map(([action,n])=>n+' '+action).join(', ')],
    spending:sevenSpendingReport(workers.length<10?['Worker','Barracks',unit]:['Barracks',unit,'Worker'])};
}

// Per-game geometry. Only plain values survive between AI calls, never Scope wrappers.
function predictStarts(friends, known, count, mines, width, height, distance) {
  if(!count || friends.length!==known.length+count || mines.length<4) return [];
  const transforms=[
    p=>({x:width-p.x,y:height-p.y}),
    p=>({x:width-p.x,y:p.y}),
    p=>({x:p.x,y:height-p.y})
  ];
  if(width===height) transforms.push(p=>({x:p.y,y:p.x}),p=>({x:width-p.y,y:height-p.x}));
  // Bucket mines so a two-tile tolerance for hand-built maps stays cheap.
  const buckets=new Map();
  const key=(x,y)=>x+','+y;
  for(const m of mines) {
    const k=key(Math.floor(m.x/3),Math.floor(m.y/3));
    if(!buckets.has(k)) buckets.set(k,[]);
    buckets.get(k).push(m);
  }
  function matches(p) {
    const x=Math.floor(p.x/3),y=Math.floor(p.y/3);
    for(let i=x-1;i<=x+1;i++) for(let j=y-1;j<=y+1;j++)
      if(buckets.get(key(i,j))?.some(m=>distance(m,p)<=2)) return true;
    return false;
  }
  const candidates=[];
  for(const transform of transforms) {
    const points=friends.map(transform);
    if(points.some(p=>friends.some(f=>distance(p,f)<12) || !mines.some(m=>distance(m,p)<14))) continue;
    if(known.some(k=>!points.some(p=>distance(p,k)<5))) continue;
    const missing=points.filter(p=>!known.some(k=>distance(p,k)<5));
    if(missing.length!==count) continue;
    candidates.push({missing,score:mines.filter(m=>matches(transform(m))).length});
  }
  candidates.sort((a,b)=>b.score-a.score);
  const best=candidates[0];
  if(!best || best.score<mines.length*.8 || best.score-(candidates[1]?.score||0)<mines.length*.1) return [];
  return best.missing;
}

function createMapIntel(scope,home,mines,distance) {
  const width=scope.getMapWidth(),height=scope.getMapHeight(),team=scope.getMyTeamNumber();
  const allies=[],opponents=[],starts={};
  for(const n of scope.getArrayOfPlayerNumbers()) {
    const t=scope.getTeamNumber(n);
    if(!t) continue;
    (t===team?allies:opponents).push(n);
    starts[n]=scope.getStartLocationForPlayerNumber(n);
  }
  if(allies.some(n=>!starts[n])) {
    const castles=scope.getBuildings({type:'Castle',team});
    for(const n of allies) {
      const own=castles.filter(c=>c.getOwnerNumber()===n);
      if(!starts[n] && own.length===1) starts[n]={x:own[0].getX(),y:own[0].getY()};
    }
  }
  const friendly=allies.map(n=>starts[n]).filter(Boolean);
  const known=opponents.map(n=>starts[n]).filter(Boolean);
  const missing=opponents.length-known.length;
  const sites=mines.map((m,index)=>({x:m.getX(),y:m.getY(),id:m.getUnitID(),index}));
  const guesses=friendly.length===allies.length ? predictStarts(friendly,known,missing,sites,width,height,distance) : [];
  const byMine=Object.fromEntries(sites.map(m=>[m.id,m]));
  const intel={byMine,width,height,allies,opponents,starts,known,missing,guesses,observed:[],sites,
    cols:Math.ceil(width/10),rows:Math.ceil(height/10),ranks:new Map()};
  if(!friendly.length) friendly.push(home);
  for(const m of sites) m.friendlyDistance=Math.min(...friendly.map(p=>distance(p,m)));
  intel.explore=sites.filter(m=>m.friendlyDistance>=14).sort((a,b)=>b.friendlyDistance-a.friendlyDistance||a.id-b.id);
  for(const p of friendly.concat(known,guesses)) mineRanking(intel,p,distance);
  refreshMapTargets(intel,home,distance);
  return intel;
}

function mineRanking(intel,p,distance) {
  const key=p.x+','+p.y;
  if(!intel.ranks.has(key)) {
    const distances={};
    for(const m of intel.sites) distances[m.id]=distance(m,p);
    const sorted=intel.sites.slice().sort((a,b)=>distances[a.id]-distances[b.id]||a.id-b.id);
    intel.ranks.set(key,{distances,sorted,near:sorted.filter(m=>distances[m.id]<14)});
  }
  return intel.ranks.get(key);
}

function refreshMapTargets(intel,home,distance) {
  const byHome=(a,b)=>distance(a,home)-distance(b,home)||a.x-b.x||a.y-b.y;
  const targets=intel.known.concat(intel.observed.slice().sort(byHome),intel.guesses.slice().sort(byHome));
  intel.targets=targets;
  const ranks=targets.map(p=>mineRanking(intel,p,distance));
  for(const m of intel.sites) m.enemyDistance=Math.min(...ranks.map(r=>r.distances[m.id]));
  const origin=ranks[0]?.distances;
  intel.search=targets.concat(origin ? intel.sites.slice().sort((a,b)=>origin[a.id]-origin[b.id]||a.x-b.x||a.y-b.y) : intel.explore);
}

// Only markerless opponents need vision checks. A sighting is an objective,
// never proof that an expansion was the owner's original starting Castle.
function updateMapSight(intel,scope,buildings,home,distance) {
  if(!intel.missing) return;
  let changed=false;
  for(const b of buildings) {
    if(b.getTypeName()!=='Castle' || intel.starts[b.getOwnerNumber()]) continue;
    const x=b.getX(),y=b.getY();
    if(!intel.observed.some(p=>p.x===x && p.y===y)) {
      intel.observed.push({x,y});
      changed=true;
    }
  }
  for(const points of [intel.guesses,intel.observed]) {
    for(let i=points.length-1;i>=0;i--) {
      const p=points[i];
      if(!scope.canSeeField(p.x,p.y)) continue;
      if(points===intel.observed && buildings.some(b=>b.getTypeName()==='Castle' && b.getX()===p.x && b.getY()===p.y)) continue;
      points.splice(i,1);
      changed=true;
    }
  }
  if(changed) refreshMapTargets(intel,home,distance);
}

// Wolf Cover keeps its own objectives and assignments. The public chat interface
// is shared with the Barracks and Workshop plans.
function reportBeast() {
  sevenHandleChat(scope.chatMessages||[],S.commander?.objective || 'Wolf Cover',()=>{
    const counts=bases.filter(b=>b.mine).map(b=>workers.filter(w=>S.jobMines[id(w)]===id(b.mine)).length);
    return {why:['Wolf Cover, '+(S.debug?.pack?.state || S.commander?.objective || 'opening')],
      army:[army.filter(u=>u.getTypeName()==='Wolf').length+' Wolves, '+army.filter(u=>u.getTypeName()==='Snake').length+' Snakes'],
      mines:[workers.length+' Workers, assigned per mine '+counts.join('/')],
      spending:[scope.getGold()+' gold, '+(S.groundBeast?.build?.type || 'Wolf/Snake production')]};
  });
}

function order(name, units, target, seconds) {
  for (const u of units) {
    if(mainRaiderGuards?.has(id(u)))continue;
    if(forwardMembers?.has(id(u)) || S.wallSeats?.[id(u)] || committed[id(u)])continue;

    const key = name + ':' + (target && target.unit ? id(target.unit) : target ? Math.round(target.x*2)+','+Math.round(target.y*2) : '');
    const previous = S.orders[id(u)];
    if (previous && previous.key === key && now-previous.time < (seconds || 3)) continue;
    if(!combatOrder(name,[u],target))continue;
    S.orders[id(u)] = {key,time: now};
  }
}
// Scope uses one-based tiles. A diagonal requires both orthogonal steps,
// so cardinal flood fill preserves the same ground connectivity.
if (!scope.seven) {
  scope.seven = {
    chatDebug:scope.venibotSelection?.debug, config: SEVEN_CONFIG, model: createSevenPredictor(), phase: 0, phaseHistory: [],
    memory: {}, pending: {}, investments: {}, jobs: {}, jobMines: {}, repairs: {}, orders: {}, squads: {},
    assignment: {}, raids: {}, nextScout: SEVEN_CONFIG.scoutStart, scoutIndex: 0, lastDebug: -99,
    spotTry: 0, maxed: false, launched: false, predictions: {}, nextPrediction: {},
    stats: {lostBuildings: 0, failedBuilds: 0, recoveredBuilds: 0, predictionCalls: 0}
  };
}
var S = scope.seven, C = S.config, P = S.model;
var now = scope.getCurrentGameTimeInSec(), me = scope.getMyPlayerNumber();
var id = u => u.getUnitID();
var byId = (a,b) => id(a)-id(b);
var pos = u => ({x: u.getX(), y: u.getY()});
// Field(px,py,true) uses ceil. The Scope grid APIs truncate their arguments.
function reachableFrom(u,x,y) {
  return scope.getClosestReachableField(Math.ceil(u.getX()),Math.ceil(u.getY()),x,y);
}
function mineSurveyTile(scout,point,mine) {
  const height=scope.getHeightLevel(mine.x,mine.y);
  const fromX=Math.ceil(scout.getX()),fromY=Math.ceil(scout.getY());
  const x=Math.round(point.x),y=Math.round(point.y);
  let best=null,bestDistance=Infinity;
  for(let dx=-4;dx<=4;dx++) for(let dy=-4;dy<=4;dy++) {
    const tx=x+dx,ty=y+dy,distance=(tx-point.x)**2+(ty-point.y)**2;
    if(distance>=bestDistance || tx<1 || ty<1 || tx>=scope.getMapWidth() || ty>=scope.getMapHeight()) continue;
    if(scope.getHeightLevel(tx,ty)!==height || !scope.positionIsPathable(tx,ty) || !scope.isReachable(fromX,fromY,tx,ty)) continue;
    best={x:tx,y:ty}; bestDistance=distance;
  }
  return best;
}
function onWalkableField(u) {
  return scope.positionIsPathable(Math.ceil(u.getX()),Math.ceil(u.getY()));
}
var dist = P.distance;
var own = scope.getUnits({player: me}).sort(byId);
var buildings = scope.getBuildings({player: me}).sort(byId);
var workers = own.filter(u => u.getTypeName() === 'Worker');
var army = own.filter(u => ['Wolf','Snake'].includes(u.getTypeName()));
var byID = {};
own.concat(buildings).forEach(u => { byID[id(u)] = u; });
var typed = type => buildings.filter(b => b.getTypeName() === type);
var done = type => typed(type).filter(b => !b.isUnderConstruction());
var start = S.start || scope.getStartLocationForPlayerNumber(me) || (buildings[0] && pos(buildings[0]));
if (!start) return;
S.start = {...start};
if (S.startingCastleId === undefined && done('Castle').length) S.startingCastleId=id(done('Castle')[0]);
var home = done('Castle')[0] ? pos(done('Castle')[0]) : start;
var cost = type => scope.getTypeFieldValue(type.toLowerCase(), 'cost') || 0;
const purchases=[];
let productionBlock='';
const foggedPads=new Map();
var budget = scope.getGold(), reserved = 0, blocking = '', usedWorkers = {};
var supply = scope.getCurrentSupply(), capacity = scope.getMaxSupply();
// Own player state only. getMaxSupply() is housing capacity, NOT the game's supply cap.
var cap = scope.player.supplyCap;
if (supply >= cap) S.maxed = true;

var {enemyWrappers,enemyBuildings}=observeEnemies();
pursueMainBuilders();
var visible = enemyWrappers.concat(enemyBuildings).map(u => P.snapshot(u, now));
if(openingWorkerRush())return "worker-rush";
var {memory,visibleIDs}=updateEnemyMemory(visible);
var observations = own.concat(buildings.filter(b => !b.isUnderConstruction())).map(u => P.snapshot(u, now));
var ownSnapshots = {};
observations.forEach(u => { ownSnapshots[u.id] = u; });
// A returning scout owns its Move order, including between the macro updates.
function combatOrder(name,units,target){
  if(S.returningScout)units=units.filter(u=>id(u)!==S.returningScout);
  if(S.kitingToCover)units=units.filter(u=>!S.kitingToCover[id(u)]);
  if(!units.length)return false;
  scope.order(name,units,target);
  return true;
}
function scoutCover(scout){
  const bows=army.filter(u=>u.getTypeName()==='Archer' && id(u)!==id(scout));
  const grouped=bows.filter(u=>bows.some(v=>v!==u && dist(pos(u),pos(v))<5));
  const anchors=(grouped.length?grouped:bows).slice().sort((a,b)=>dist(pos(scout),pos(a))-dist(pos(scout),pos(b))||byId(a,b));
  for(const bow of anchors){
    const p=pos(bow),q=reachableFrom(scout,p.x,p.y);
    if(q && dist(q,p)<2)return {point:q,range:bow.getEffectiveValue('range')};
  }
  return null;
}
function wolfCutsOffScout(scout,destination,cover){
  if(!cover)return false;
  const a=ownSnapshots[id(scout)],length=dist(a,destination);
  // Look one decision ahead and allow the Wolves to intercept halfway back.
  const step=Math.min(1,a.speed/Math.max(.01,length));
  const next={x:a.x+(destination.x-a.x)*step,y:a.y+(destination.y-a.y)*step};
  const gap=dist(next,cover.point);
  if(gap<cover.range*.6)return false;
  const halfway={x:(next.x+cover.point.x)/2,y:(next.y+cover.point.y)/2};
  return memory.some(e=>{
    if(e.type!=='Wolf' || now-e.seen>8)return false;
    const reach=e.speed*(1+gap/(2*a.speed))+e.range+e.radius+a.radius;
    if(dist(e,halfway)>reach)return false;
    const walk=scope.getGroundDistance(Math.ceil(e.x),Math.ceil(e.y),Math.ceil(halfway.x),Math.ceil(halfway.y));
    return (walk>0 || dist(e,halfway)<1) && walk<=reach;
  });
}
function returnScout(scout,cover){
  S.returningScout=id(scout);
  S.scoutId=null;
  delete S.orders[id(scout)];
  scope.order('Move',[scout],cover.point);
}
const activeScout=byID[S.scoutId];
if(activeScout?.getTypeName()==='Archer'){
  const cover=scoutCover(activeScout);
  if(wolfCutsOffScout(activeScout,pos(activeScout),cover)){
    returnScout(activeScout,cover);
    S.nextScout=Math.max(S.nextScout,now+C.scoutFrequency);
  }
} else if(S.returningScout){
  const scout=byID[S.returningScout],cover=scout && scoutCover(scout);
  const point=cover?.point || (scout && reachableFrom(scout,home.x,home.y));
  if(!point || dist(pos(scout),point)<(cover?cover.range*.6:3))delete S.returningScout;
  else returnScout(scout,{point});
}
var mines = scope.getBuildings({type: 'Goldmine'}).sort(byId);
S.unsafeMines=S.unsafeMines||{};
S.surveyedMines=S.surveyedMines||{};
for(const m of mines) if(scope.canSeeField(m.getX(),m.getY())) {
  const gold=m.getValue('gold');
  S.surveyedMines[id(m)]={time:now,available:gold>0,gold};
}
const surveySafe=m=>!(S.unsafeMines[m.getX()+','+m.getY()]>now);
// Neutral mines' positions are public map information; depletion is read only in vision.
var mineAvailable = m => S.surveyedMines[id(m)]?.available!==false;
var observedPower=e=>P.power(e)*(e.lastPositionCleared?0.15:1)*Math.max(0.25,1-(now-e.seen)/C.memorySeconds);
var bases = typed('Castle').concat(typed('Fortress')).map(b => {
  const p = pos(b);
  const mine = mines.filter(m => mineAvailable(m) && dist(pos(m),p) < 14).sort((a,b) => dist(pos(a),p)-dist(pos(b),p) || id(a)-id(b))[0];
  const threats = memory.filter(e => e.damage > 0 && dist(e,p) < C.threatRadius + Math.min(8,e.uncertainty));
  const threat = threats.reduce((sum,e) => sum+observedPower(e),0);
  const support = observations.filter(u => u.building && u.damage > 0 && dist(u,p)<14).reduce((sum,u) => sum+P.power(u),0);
  return {id: id(b), ...p, mine, finished: !b.isUnderConstruction(), threat, support, threats, workers: 0};
});
var totalPower = army.reduce((v,u) => v + P.power(ownSnapshots[id(u)]),0);
const screenBows=army.filter(u=>u.getTypeName()==='Archer' && bases.some(b=>dist(pos(u),b)<20));
const screenWolves=visible.filter(e=>e.type==='Wolf' && screenBows.some(b=>dist(e,pos(b))<22));
const committed=S.committedScreen??={};
// Keep a Worker on its way to its assigned Archer. Once it arrives, the
// ordinary local defense planner owns combat, recovery, and mining again.
function reachedScreenBow(w,bow){
  if(dist(pos(w),pos(bow))>3)return false;
  const path=scope.getGroundDistance(w.getX(),w.getY(),bow.getX(),bow.getY());
  return path>=0 && path<=4;
}
const arrived=S.arrivedScreen??={};
if(screenWolves.length)S.lastScreenWolf=now;
if(!screenBows.length || now-S.lastScreenWolf>3)S.arrivedScreen={};
for(const wid of Object.keys(arrived))if(!byID[wid])delete arrived[wid];
for(const wid of Object.keys(committed)){
  const bow=byID[committed[wid]],w=byID[wid];
  if(!w || !bow || !screenBows.includes(bow) || now-S.lastScreenWolf>3)delete committed[wid];
  else if(reachedScreenBow(w,bow)){
    S.arrivedScreen[wid]=true;
    delete committed[wid];
    delete S.orders[wid];
  }
  else usedWorkers[wid]=true;
}
// Overlapping Castle radii often see the same raid. Allocate a defender budget for it once.
const nearestThreatBase={};
for(const b of bases) {
  b.defenseDemand=0;
  for(const e of b.threats) {
    const previous=nearestThreatBase[e.id];
    if(!previous||dist(b,e)<dist(previous,e)||(dist(b,e)===dist(previous,e)&&b.id<previous.id)) nearestThreatBase[e.id]=b;
  }
}
for(const e of memory) {
  const b=nearestThreatBase[e.id];
  if(b) b.defenseDemand+=observedPower(e);
}
const combatSupply=army.reduce((sum,u)=>sum+scope.getTypeFieldValue(u.getTypeName().toLowerCase(),'supply'),0);
const naturalAnchor=bases.find(b=>b.id===S.naturalId && b.finished);
// Share the recovery posture between guard movement and mine staffing.
const holdTogether=!S.launched && !!naturalAnchor &&
  (army.length<=6 || combatSupply<16);
const mainCastle=done('Castle')[0];
const coveredCastle=baseId=>!holdTogether || baseId===naturalAnchor.id || baseId===id(mainCastle);
var emergency = bases.some(b => b.threat > Math.max(50,totalPower+b.support)*C.emergencyRatio);
var safeBases = bases.filter(b => b.finished && b.mine && b.threat < Math.max(70,totalPower+b.support));
if (!safeBases.length) safeBases = bases.filter(b => b.finished && b.mine);
// A surviving Castle can receive deliveries from a distant mine after its own runs dry.
if(!safeBases.length) {
  for(const b of bases.filter(b=>b.finished)) {
    const options=mines.filter(m=>mineAvailable(m) && surveySafe(m) &&
      !memory.some(e=>(e.building||e.damage>0)&&dist(e,pos(m))<14))
      .sort((a,c)=>dist(pos(a),b)-dist(pos(c),b)||id(a)-id(c));
    const worker=workers.find(onWalkableField);
    if(!worker) continue;
    const mine=options.slice(0,6).find(m=>{
      const edge=reachableFrom(worker,m.getX(),m.getY());
      return edge && dist(edge,pos(m))<4;
    });
    if(mine) safeBases.push({...b,mine,remote:true});
  }
}


const mapIntel=S.mapIntel ||= createMapIntel(scope,start,mines,dist);
const enemyStarts=mapIntel.known;
const excludedMines=expansionExclusions();
const expansionMines=mines.filter(m=>!excludedMines.has(id(m)));

// Beast has no Archer wall or dedicated Rax opening escort. Its replay
// controller owns builder selection, including recovery after a lost builder.
const mainRaiderGuards=new Set(),forwardMembers=new Set(),castleScreeners=new Set();
const buildersAtSite=new Map(),lightWolfWall=false,wallWolves=[];
const canScreenWolf=wid=>!usedWorkers[wid];
let defence,cageTargets,raided;
// Reserve the retreat order before assigning guards, scouts or field micro.
const fallingBack=new Set();
// Meet a Wolf raid on the safe side of the first expansion. Reserve
// only available miners and release them to their assigned mines on exit.

function coverNatural(state,busy){
  const old=state.cover;
  state.cover=null;
  const base=bases.find(b=>b.id===S.naturalId);
  if(!base || bases.length!==2 || now>380)return;
  const radius=base.finished?14:16;
  const raid=visible.filter(e=>e.type==='Wolf' && dist(e,base)<=radius);
  if(raid.length<2 || visible.some(e=>e.type!=='Wolf' && e.type!=='Worker' &&
    !e.building && e.damage>0 && dist(e,base)<=radius))return;
  const nearest=raid.slice().sort((a,b)=>dist(a,base)-dist(b,base)||a.id-b.id)[0];
  const distance=dist(nearest,base);

  const team=army.filter(u=>dist(pos(u),base)<=14);
  const wolves=team.filter(u=>u.getTypeName()==='Wolf');
  if(!wolves.length)return;
  // Call miners only when the pack is already falling back
  // under pursuit near the natural.
  if(!old){
    const returning=wolves.filter(u=>state.withdrawUntil?.[id(u)]>now);
    if(returning.length<Math.ceil(army.filter(u=>u.getTypeName()==='Wolf').length*0.5))return;
    // Only interrupt the miners when the pack cannot hold the chase.
    if(raid.length-wolves.length<2)return;
    if(!base.finished){
      // A distant miner must have time to cross and cover the builder.
      // Near completion the normal transfer will bring miners here.
      const castle=byID[base.id];
      const available=workers.filter(w=>!busy.has(id(w)));
      if(!castle || !available.length)return;
      const arrivals=available.map(w=>dist(pos(w),base)/Math.max(0.1,ownSnapshots[id(w)].speed)).sort((a,b)=>a-b);
      const arrival=arrivals[Math.min(4,arrivals.length)-1];
      // Allow the whole group to arrive and fight before normal transfers.
      if(castle.getValue('buildTicksLeft')/20 < arrival+10)return;
    }else{
      // Only fall back to actual mining support, never an empty site.
      const miners=workers.filter(w=>!busy.has(id(w)) && dist(pos(w),base)<10);
      if(miners.length<4)return;
    }
  }
  const power=xs=>xs.reduce((v,a)=>v+P.power(a),0);
  const enemy=power(raid);
  const support=power(team.map(u=>ownSnapshots[id(u)]));
  // Allow for injuries and supporting Snakes. Cap help at four so the
  // rest of the economy keeps mining, and never borrow the builder.
  const deficit=(enemy-support)/(enemy/raid.length||1);
  const gap=team.length>wolves.length ? deficit : Math.max(raid.length-wolves.length,deficit);
  // Keep mining through marginal deficits when Snakes cover the pack.
  // Once engaged, scale down as reinforcements arrive.
  if(!old && gap<1)return;
  const requested=Math.min(4,Math.max(0,Math.ceil(gap*2)));
  // A short commitment prevents a wounded pursuer briefly leaving
  // vision from peeling Workers off during melee.
  const contact=base.finished && distance<=7;
  const until=contact && requested && !(old?.until>now) ? now+5 : old?.until;
  const need=contact && until>now ? Math.max(requested,old?.ids.length||0) : requested;
  if(!need && distance>7)return;
  const eligible=workers.filter(u=>!busy.has(id(u)) && u.getCurrentHP()>u.getEffectiveValue('hp')*0.45 &&
    (!base.finished || dist(pos(u),base)<13 || old?.ids.includes(id(u))));
  const score=u=>dist(pos(u),base)-(old?.ids.includes(id(u))?40:0);
  const helpers=eligible.sort((a,b)=>score(a)-score(b)||byId(a,b)).slice(0,Math.min(need,Math.max(0,workers.length-7)));
  const anchor=base.finished && base.mine?pos(base.mine):home;
  const offset=5/Math.max(1,dist(base,anchor));
  const rally={x:base.x+(anchor.x-base.x)*offset,y:base.y+(anchor.y-base.y)*offset};
  const arrived=helpers.filter(w=>dist(pos(w),base)<=8).length;
  const fight=distance<=(base.finished?7:9) && arrived>=Math.min(need,3);
  state.cover={until,ids:helpers.map(id),enemies:raid.length,wolves:wolves.length,arrived,fight};
  for(const w of helpers){
    busy.add(id(w));
    usedWorkers[id(w)]=true;
    const engage=distance<=(base.finished?7:8);
    move(w,engage?nearest:rally,engage?'AMove':'Move');
  }
  for(const u of team){
    fallingBack.add(id(u));
    move(u,fight?nearest:rally,fight?'AMove':'Move');
  }
}

function withdrawFieldArmy(state){
  const combatant=a=>!a.building && a.type!=='Worker' && a.damage>0 && a.hp>0;
  const militia=enemyWrappers.filter(e=>e.getTypeName()==='Worker' &&
    (/Attack|AMove/.test(e.getCurrentOrderName()||'') ||
     now*20-e.getValue('tickOfLastWeaponFired')<35)).map(e=>P.snapshot(e,now));
  const friends=observations.filter(combatant), foes=visible.filter(combatant);
  const strength=(side,targets)=>side.reduce((sum,a)=>
    sum+(targets.some(b=>b.flying?a.air:a.ground)?P.power(a):0),0);
  const halls=bases.filter(b=>b.finished);
  const previous=state.withdrawUntil||{};
  const until=state.withdrawUntil={};
  const wolves=now<300?army.filter(u=>!fallingBack.has(id(u)) && u.getTypeName()==='Wolf'):[];
  function withdrawPoint(u,a,enemies){
    const base=halls.slice().sort((b,c)=>dist(a,b)-dist(a,c)||b.id-c.id)[0]||home;
    let destination=reachableFrom(u,base.x,base.y);
    // Don't run through the opposing line if it cuts us off from home.
    const closest=enemies.slice().sort((b,c)=>dist(a,b)-dist(a,c)||b.id-c.id)[0];
    if(closest && (closest.x-a.x)*(base.x-a.x)+(closest.y-a.y)*(base.y-a.y)>0){
      const scale=9/Math.max(0.1,dist(a,closest));
      const x=Math.max(1,Math.min(scope.getMapWidth()-1,Math.round(a.x+(a.x-closest.x)*scale)));
      const y=Math.max(1,Math.min(scope.getMapHeight()-1,Math.round(a.y+(a.y-closest.y)*scale)));
      const away=reachableFrom(u,x,y);
      if(away && dist(away,closest)>dist(a,closest)+1)destination=away;
    }
    return destination;
  }
  // Count only close support. Pass the same expiry to incoming Wolves
  // so reinforcements turn together without renewing each other forever.
  // At the mining line, include nearby defenders in the count.
  function defend(a,points,hostiles){
    if(!bases.some(b=>dist(a,b)<13 && hostiles.some(e=>dist(e,b)<13)))return false;
    const close=hostiles.filter(e=>dist(e,a)<10);
    return close.length && points.filter(b=>dist(b,a)<=10).length>=close.length;
  }
  function screen(time,units,hostiles,deadlines){
    const points=units.map(u=>({...pos(u),id:id(u)}));
    const alerts=[];
    for(const a of points){
      const contact=hostiles.filter(e=>dist(a,e)<=10);
      if(!contact.length)continue;
      const support=points.filter(b=>dist(a,b)<=7);
      const end=contact.length>support.length?time+2:deadlines[a.id];
      if(end>time)alerts.push({a,end,contact});
    }
    // Cancel the shared retreat at the first safe regroup. Count only
    // Wolves able to join the frontline immediately.
    const ready=new Set();
    for(const a of points){
      const nearby=hostiles.filter(e=>dist(a,e)<10);
      const together=points.filter(b=>dist(a,b)<=6);
      if(nearby.length && together.length>=nearby.length && together.length>=2 &&
         nearby.some(e=>dist(a,e)<6)){
        for(const b of together)ready.add(b.id);
      }
    }
    for(const {a,end,contact} of alerts)for(const b of points){
      if(dist(a,b)<=13 && contact.some(e=>dist(e,b)<=13))
        deadlines[b.id]=Math.max(deadlines[b.id]||0,end);
    }
    if(deadlines===previous)for(const key of ready)delete deadlines[key];
  }
  const opening=wolves.length && wolves.length===army.length && foes.every(e=>e.type==='Wolf');
  if(opening && !militia.length)screen(now,wolves,foes,previous);
  // Interrupt an attack-move between commander updates on fresh vision.
  if(opening)for(const ms of [200,400,600,800]){
    scope.setTimeout(()=>{
      if(state.withdrawUntil!==until)return;
      const time=scope.getCurrentGameTimeInSec();
      const live=wolves.filter(u=>u.getValue('isAlive'));
      const seen=scope.getUnits({enemyOf:me}).filter(e=>e.getTypeName()==='Wolf' &&
        e.getValue('isAlive') && visibleEnemy(e,Math.round(time*20))).map(pos);
      if(!seen.length)return;
      screen(time,live,seen,until);
      const positions=live.map(pos);
      for(const u of live){
        if(defend(pos(u),positions,seen))continue;
        if(!(until[id(u)]>time) || fallingBack.has(id(u)))continue;
        const dest=withdrawPoint(u,pos(u),seen);
        if(!dest)continue;
        fallingBack.add(id(u));
        delete S.orders[id(u)];
        scope.order('Move',[u],dest);
      }
    },ms);
  }
  const report=[];
  for(const u of army){
    if(fallingBack.has(id(u)))continue;
    const a=ownSnapshots[id(u)];
    const early=a.type==='Wolf' && now<300;
    if(!early && halls.some(b=>dist(a,b)<=9))continue;
    const pulled=militia.filter(e=>dist(a,e)<7);
    const enemies=foes.filter(e=>dist(a,e)<=(early?10:12)).concat(pulled);
    const allies=friends.filter(f=>dist(a,f)<=(early?10:12));
    const theirs=strength(enemies,allies), ours=strength(allies,enemies);
    // Cross the sight boundary without immediately turning back into pursuit.
    const wolvesOnly=early && enemies.every(e=>e.type==='Wolf') && allies.every(f=>f.type==='Wolf');
    const workerFight=pulled.length && !halls.some(b=>dist(a,b)<10) && (early || allies.every(f=>f.type==='Wolf'));
    if(opening && !workerFight && defend(a,friends,foes))continue;
    if(workerFight || (wolvesOnly?enemies.length>allies.length:theirs>ours)){
      until[a.id]=Math.max(previous[a.id]||0,now+(wolvesOnly?2:5));
      if(workerFight)state.lastPull={time:now,workers:pulled.length,wolves:allies.length};
    }
    else if((!enemies.length||early) && previous[a.id]>now)until[a.id]=previous[a.id];
    else continue;
    const destination=withdrawPoint(u,a,enemies);
    if(!destination)continue;
    fallingBack.add(a.id);
    delete S.orders[a.id];
    scope.order('Move',[u],destination);
    report.push({id:a.id,type:a.type,ours,theirs,pulled:pulled.length});
  }
  return report;
}

function reserveBeastDefense(busy,state){
  const nonMiners=workers.filter(w=>busy.has(id(w)) || /^(Build |Repair)/.test(w.getCurrentOrderName()||''));
  for(const w of nonMiners){
    usedWorkers[id(w)]=true;
    busy.add(id(w));
  }
  S.jobMines=state.jobs;
  const natural=bases.find(b=>b.id!==S.startingCastleId);
  if(natural)S.naturalId=natural.id;
  raided=bases.filter(b=>b.finished && b.threats.filter(e=>e.seen===now&&!e.building&&e.type!=='Worker'&&dist(e,b)<16).length>=2)
    .sort((a,b)=>b.threat-a.threat||a.id-b.id)[0];
  return {helpers:[],guards:[]};
}

// Score only pathable steps, using the projected clearance at each impact.
function splashEscape(s,impacts,home){
  if(impacts.length){
    const a=pos(s),radius=s.getEffectiveValue('radius'),speed=s.getEffectiveValue('movementSpeed');
    if(impacts.some(r=>dist(a,r)<r.radius+radius)){
      // Prefer the shortest safe move. Bias toward home when several steps give similar clearance.
      let best=-Infinity,escape;
      for(const length of [1,2,3]){
        for(const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1],[.707,.707],[.707,-.707],[-.707,.707],[-.707,-.707]]){
          const dest={x:a.x+dx*length,y:a.y+dy*length};
          if(dest.x<1||dest.y<1||dest.x>=scope.getMapWidth()-1||dest.y>=scope.getMapHeight()-1||!scope.positionIsPathable(Math.ceil(dest.x),Math.ceil(dest.y)))continue;
          let margin=1;
          for(const r of impacts){
            const step=Math.min(length,Math.max(0,r.ticksToImpact-2)*speed);
            margin=Math.min(margin,Math.hypot(a.x+step*dx-r.x,a.y+step*dy-r.y)-r.radius-radius);
          }
          const score=Math.round(margin*10000)-Math.round(dist(dest,home)*50);
          if(margin>0.1&&score>best){best=score;escape=dest;}
        }
        if(escape)return escape;
      }
    }
  }
}

function commandBeastPack(pack,state,enemyStart,report){
  const working=bases.filter(b=>b.finished && b.mine);
  const mineCount=new Set(working.map(b=>id(b.mine))).size;
  const nearHome=e=>bases.some(b=>dist(e,b)<13);
  const danger=visible.filter(e=>!e.building && e.damage>0 && nearHome(e) &&
    e.type!=='Worker');
  const tradeLead=counterattackTrade(S.trade ||= {},scope.getUnitGoldTrade?.(),now,raided,C.commander.counterattackWindow);
  const workerSupply=workers.length*scope.getTypeFieldValue('worker','supply');
  // The human push was about 27 light Beasts. Keep Veni's attrition,
  // counterattack and rebuild rules, with a pack-sized readiness threshold.
  const policy={...C.commander,launchSupply:54,minCounterCombatSupply:42,
    relaunchHeadroom:Math.max(C.commander.relaunchHeadroom,cap-workerSupply-54)};
  const fieldSupply=pack.reduce((s,u)=>s+scope.getTypeFieldValue(u.getTypeId(),'supply'),0);
  const builder=Object.values(state.pending).find(p=>p.site && byID[p.actor]?.getCurrentOrderName()==='Build Castle');
  const expanding=mineCount<3 && (builder || bases.some(b=>!b.finished));
  const homeThreat=danger.length>0;
  S.commander=selectCommanderObjective(S.commander,{
    expansionMission:!!expanding,tradeLead,homeThreat,expansionReady:false,
    castles:mineCount,missingMiners:!homeThreat && workers.length<Math.min(24,mineCount*C.workersPerMine),
    combatSupply:fieldSupply,workerSupply,cap,hardCap:supply>=cap,
    firstAttackSent:S.firstAttackAt!==undefined,cheapestCombatSupply:scope.getTypeFieldValue('wolf','supply')
  },policy);
  scope.traceVenibot?.('proposal',S.commander.objective,S.commander.reason);
  if(homeThreat)S.commander={objective:'defend',reason:'protect the mining lines'};
  scope.traceVenibot?.('decision',S.commander.objective,S.commander.reason);
  const main=pack;
  if(!main.length)return;
  const squad=S.squads.main ||= {state:'gather',since:now};
  squad.members=main.map(id);
  for(const uid of squad.members)S.assignment[uid]='main';
  const center={x:0,y:0};
  for(const u of main){center.x+=u.getX()/main.length;center.y+=u.getY()/main.length;}
  const nearest=(list,p)=>list.slice().sort((a,b)=>dist(a,p)-dist(b,p)||a.id-b.id)[0];
  const staging=state.wall?.placed.wolvesden && !state.wall.placed.castle && !state.wall.abandoned && main.length>=3 && !raided && state.wall.pocket;
  const front=raided || (enemyStart && nearest(working,enemyStart)) || working.at(-1) || home;
  const delta=enemyStart?Math.max(1,dist(front,enemyStart)):1;
  const rally=staging || (enemyStart?{x:front.x+3*(enemyStart.x-front.x)/delta,y:front.y+3*(enemyStart.y-front.y)/delta}:front);
  const anchor=nearest(working,center)||home;
  const local=visible.filter(e=>e.damage>0 && dist(e,center)<18);
  // Use the shared terrain and combat model only for a local engagement.
  // Unsupported mechanics (including Werewolf Smash) never trigger a
  // simulated retreat. The commander can still recall a depleted pack.
  if(local.length && now>=(S.nextPrediction.main||0)){
    const team=main.map(u=>ownSnapshots[id(u)]).filter(a=>dist(a,center)<19);
    const forecast=P.evaluate(team,local,anchor,C.predictor,P.contactTerrainSafe(scope,center,local),
      local.some(e=>e.type==='Wolf')?P.groundSteps(scope):null);
    S.stats.predictionCalls++;
    S.nextPrediction.main=now+C.predictionInterval;
    S.predictions.main=forecast;
    state.fieldChecks=(state.fieldChecks||0)+1;
    const hold=forecast.outcomes.find(o=>o.behavior==='hold');
    if(!homeThreat && forecast.trusted && forecast.actionReliable && forecast.choice==='retreat' &&
       hold && hold.survival<C.retreatSurvival)state.retreatUntil=now+C.retreatSeconds;
  }
  const retreat=!homeThreat && now<state.retreatUntil;
  const target=nearest(danger,center);
  const objective=S.commander.objective;
  const grouped=main.filter(u=>dist(pos(u),center)<14).length>=Math.ceil(main.length*C.gatherFraction);
  if(objective!=='attack'||retreat)S.launched=false;
  else if(grouped){
    S.launched=true;
    S.firstAttackAt??=now;
  }
  const economicTargets=memory.filter(e=>e.building && !e.lastPositionCleared);
  const goal=nearest(economicTargets.filter(e=>e.type==='Castle'||e.type==='Fortress'),center) ||
    nearest(economicTargets,center) || enemyStart;
  const escort=expanding && (staging || bases.find(b=>!b.finished)||builder?.site);
  // Once the pack is large, intercept small raids with the nearest troops.
  // Keep the rest on offense so distant reinforcements never reverse en masse.
  const split=target && main.length>=52 && danger.length<=16 && goal;
  const interceptors=split?new Set(main.slice().sort((a,b)=>dist(pos(a),target)-dist(pos(b),target)||byId(a,b))
    .slice(0,Math.max(6,danger.length*2)).map(id)):null;
  const next=target?'defend':retreat?'retreat':S.launched?'attack':escort?'escort':'gather';
  if(next!==squad.state)squad.since=now;
  squad.state=next;
  squad.objective=target || (retreat?anchor:S.launched?goal:escort) || rally;
  squad.reinforcing=[];
  for(const u of main){
    const a=ownSnapshots[id(u)];
    if(split){
      if(!local.some(e=>P.edge(a,e)<=a.range && (e.flying?a.air:a.ground)))
        move(u,interceptors.has(a.id)?target:goal,'AMove');
      continue;
    }
    const away=dist(a,center)>14 && dist(a,squad.objective)>dist(center,squad.objective);
    if(away && next==='attack' && !local.some(e=>P.edge(a,e)<a.range+2)){
      squad.reinforcing.push(a.id);
      move(u,center,'AMove');
    }else if(retreat)move(u,anchor);
    else if(next==='gather' && !local.some(e=>dist(e,a)<7)){
      if(dist(a,rally)>5)move(u,rally);
      else if(u.getCurrentOrderName()!=='Hold Position')order('Hold Position',[u],null,2);
    }
    else if(!local.some(e=>P.edge(a,e)<=a.range && (e.flying?a.air:a.ground)))
      move(u,squad.objective,'AMove');
  }
  report.pack={state:next,size:main.length,reinforcing:squad.reinforcing.length,
    supply:fieldSupply,checks:state.fieldChecks||0,choice:S.predictions.main?.choice};
  if(retreat || !local.length)return;
  // Keep Wolves in melee, focus reachable targets with Snakes, and leave
  // Werewolf Smash to the ability controller.
  const snakes=main.filter(u=>u.getTypeName()==='Snake');
  controlWolves(main.filter(u=>u.getTypeName()==='Wolf'),enemyWrappers,'commit');
  if(snakes.length)controlBeastSnakes(snakes);
}

function controlBeastSnakes(snakes){
  const history=S.snakeDodge ||= {observations:{},impacts:[],history:[]};
  function fight(){
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const foes=scope.getUnits({enemyOf:me}).filter(e=>!e.isNeutral() && scope.canSeeField(e.getX(),e.getY()) &&
      (!e.getEffectiveValue('isInvisible') || e.getValue('isDetectedUntil')>=tick));
    const guns=foes.filter(e=>e.getTypeName()==='Catapult');
    const impacts=estimateCatapultImpacts(guns,snakes.filter(s=>s.getValue('isAlive')),tick,history);
    const shots=new Map();
    let engaged=guns.length>0 || impacts.length>0;
    for(const s of snakes){
      if(!s.getValue('isAlive') || !s.getValue('isActive'))continue;
      const escape=splashEscape(s,impacts,home);
      if(escape){scope.order('Move',[s],escape);engaged=true;continue;}
      let target=null,pursuer=null,best=Infinity,closest=Infinity;
      for(const e of foes){
        const gap=Math.hypot(e.getX()-s.getX(),e.getY()-s.getY())-e.getEffectiveValue('radius')-s.getEffectiveValue('radius');
        if(gap<closest && e.getEffectiveValue('range')<2 && e.getEffectiveValue('dmg')>0){closest=gap;pursuer=e;}
        if(gap>s.getEffectiveValue('range') || !s.getEffectiveValue(e.getFieldValue('isFlying')?'canAttackFlying':'canAttackGround'))continue;
        const remaining=e.getCurrentHP()-(shots.get(e.getUnitID())||0);
        const score=(remaining<=0?10000:0)+(e.getTypeName()==='Mage'?0:e.getEffectiveValue('dmg')>0?100:1000)+Math.max(0,remaining)+gap;
        if(score<best){best=score;target=e;}
      }
      const since=tick-s.getValue('tickOfLastWeaponFired');
      const reload=s.getEffectiveValue('weaponCooldown')-since;
      if(pursuer && closest<1.4 && reload>5 && since>=s.getEffectiveValue('weaponDelay')){
        const dx=s.getX()-pursuer.getX(),dy=s.getY()-pursuer.getY(),length=Math.hypot(dx,dy)||1;
        const x=s.getX()+2*dx/length,y=s.getY()+2*dy/length;
        if(x>1 && y>1 && x<scope.getMapWidth()-1 && y<scope.getMapHeight()-1 && scope.positionIsPathable(Math.ceil(x),Math.ceil(y))){
          scope.order('Move',[s],{x,y});engaged=true;continue;
        }
      }
      if(target){
        engaged=true;
        shots.set(target.getUnitID(),(shots.get(target.getUnitID())||0)+s.getEffectiveValue('dmg'));
        if(s.getCurrentOrderName()!=='Attack' || s.getValue('targetUnit')?.id!==target.getUnitID())scope.order('Attack',[s],{unit:target});
      }
    }
    return engaged;
  }
  if(fight())for(const delay of [200,400,600,800])scope.setTimeout(fight,delay);
}

// Four-connected traversal has the same reachability as the engine's grid:
// a diagonal step requires both adjacent orthogonal cells to be open.
function checkOpeningWall(mine,worker) {
  const origin=mine.getBuildPosition(), width=mapIntel.width, height=mapIntel.height;
  if(width*height>150000) return null;
  const stride=width+2, index=(x,y)=>y*stride+x;
  const grid=new Uint8Array(stride*(height+2)), visits=new Int32Array(grid.length);
  const queue=new Int32Array(grid.length), directions=[1,-1,stride,-stride];
  const parent=new Int32Array(grid.length); let stamp=0;
  for(let y=1;y<=height;y++) for(let x=1;x<=width;x++) grid[index(x,y)]=scope.positionIsPathable(x,y);
  const open=(i,wide)=>grid[i] && (!wide || (grid[i+1] && grid[i+stride] && grid[i+stride+1]));
  function nearest(x,y,accept) {
    let best=0,score=Infinity;
    for(let i=0;i<grid.length;i++) if(accept(i)){
      const d=(i%stride-x)**2+(Math.floor(i/stride)-y)**2;
      if(d<score){best=i;score=d;}
    }
    return best;
  }
  function flood(from,wide,target) {
    stamp++;
    if(!from || !open(from,wide))return false;
    let end=1; queue[0]=from; visits[from]=stamp;
    for(let j=0;j<end;j++) {
      if(queue[j]===target)return true;
      for(const step of directions){
        const next=queue[j]+step;
        if(visits[next]!==stamp && open(next,wide)){queue[end++]=next;visits[next]=stamp;parent[next]=queue[j];}
      }
    }
    return false;
  }
  const main=nearest(home.x,home.y,i=>open(i,true));
  flood(main,true,0);
  const field=nearest(width/2,height/2,i=>visits[i]===stamp && open(i,true));
  if(!field || !main || field===main)return null;
  const approaches=enemyStarts.map(p=>nearest(p.x,p.y,i=>grid[i]));
  if(!approaches.length)return null;
  const enemyExits=enemyStarts.map(p=>nearest(p.x,p.y,i=>open(i,true)));
  const sizes=['house','wolvesden','castle'].map(type=>scope.getTypeFieldValue(type,'size'));
  const cache=new Map(), mineX=origin.x+1,mineY=origin.y+1;
  const mineLevel=scope.getHeightLevel(mineX,mineY);
  function pad(x,y,type,size){
    const key=type+','+x+','+y;
    if(cache.has(key))return cache.get(key);
    let result=null;
    if(x>=2 && y>=2 && x+size<=width && y+size<=height && scope.canBuildAt(x,y,type)){
      const cells=[];
      for(let dx=0;dx<size;dx++)for(let dy=0;dy<size;dy++)cells.push(index(x+dx,y+dy));
      if(cells.every(i=>grid[i]))result={x,y,size,cells};
    }
    cache.set(key,result);return result;
  }
  function touching(b,type,size){
    const pads=[];
    function add(x,y){const p=pad(x,y,type,size);if(p)pads.push(p);}
    for(let d=1-size;d<b.size;d++){
      add(b.x+d,b.y-size);add(b.x+d,b.y+b.size);
      add(b.x-size,b.y+d);add(b.x+b.size,b.y+d);
    }
    return pads;
  }
  const bounds=Math.ceil(scope.getMineDistance()+4+sizes[2]);
  const castles=[];
  for(let x=mineX-bounds;x<=mineX+bounds;x++)for(let y=mineY-bounds;y<=mineY+bounds;y++){
    const cx=x+(sizes[2]-1)/2,cy=y+(sizes[2]-1)/2;
    const gap=Math.hypot(cx-mineX,cy-mineY);
    if(gap>scope.getMineDistance()+4 || scope.getHeightLevel(cx,cy)!==mineLevel)continue;
    const c=pad(x,y,'castle',sizes[2]);if(c)castles.push({...c,gap,cx,cy});
  }
  castles.sort((a,b)=>a.gap-b.gap || dist(a,home)-dist(b,home));
  // Test full walls first. In the second pass the only extra opening allowed
  // is on the mine side of the wall, at any distance from the mine.
  for(const kind of ['full','one-side']){
   let best=null,bestCost=-1,bestGap=Infinity;
   for(const c of castles){
    // Castle sites are ordered by mining distance. Rank walls at the closest viable distance.
    if(c.gap>bestGap)break;
    const lane=[],vx=mineX-c.cx,vy=mineY-c.cy;
    for(let x=Math.max(1,Math.min(c.x,mineX)-2);x<=Math.min(width,Math.max(c.x+c.size,mineX)+2);x++)
      for(let y=Math.max(1,Math.min(c.y,mineY)-2);y<=Math.min(height,Math.max(c.y+c.size,mineY)+2);y++){
        const t=((x-c.cx)*vx+(y-c.cy)*vy)/(c.gap*c.gap),i=index(x,y);
        if(grid[i]&&t>0&&t<1&&Math.hypot(x-c.cx-t*vx,y-c.cy-t*vy)<=1.5)lane.push(i);
      }
    // Reserve all open ground across the facing edges, including the existing
    // three-tile mining lane. A legal building footprint can still block mining.
    const back=[];
    if(kind==='one-side'){
      // Temporarily close only the mine-facing exit to the map edge. A Wolf
      // reaching the main even then can still enter around the building side.
      const scale=Math.max(Math.abs(vx),Math.abs(vy));
      for(let step=1;;step++){
        const x=Math.round(mineX+step*vx/scale),y=Math.round(mineY+step*vy/scale);
        if(x<1||x>width||y<1||y>height)break;
        const i=index(x,y);if(grid[i])back.push(i);
      }
    }    const haul=new Set(lane);
    const right=c.x+c.size-1,bottom=c.y+c.size-1;
    const mx0=origin.x,my0=origin.y,mx1=mx0+2,my1=my0+2;
    function reserve(x0,x1,y0,y1){
      for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++)haul.add(index(x,y));
    }
    if(right<mx0 || mx1<c.x)
      reserve(Math.min(right,mx1)+1,Math.max(c.x,mx0)-1,Math.max(c.y,my0),Math.min(bottom,my1));
    if(bottom<my0 || my1<c.y)
      reserve(Math.max(c.x,mx0),Math.min(right,mx1),Math.min(bottom,my1)+1,Math.max(c.y,my0)-1);
    // Generate all legal adjoining pads on the original terrain, before masking.
    const pairs=touching(c,'wolvesden',sizes[1]).map(b=>({b,houses:touching(b,'house',sizes[0]).filter(h=>
      h.x+h.size<=c.x||h.y+h.size<=c.y||c.x+c.size<=h.x||c.y+c.size<=h.y)}));
    for(const {b,houses} of pairs){
      if(b.cells.some(i=>haul.has(i)))continue;
      const blocked=new Set([...c.cells,...b.cells,...lane,...back]);
      for(const i of blocked)grid[i]=0;
      // Any House that misses an existing bypass leaves that exact path open.
      const bypass=new Set();
      if(flood(main,false,field))for(let i=field;i!==main;i=parent[i])bypass.add(i);
      for(const h of houses){
        if(h.cells.some(i=>haul.has(i)))continue;
        if(bypass.size&&!h.cells.some(i=>bypass.has(i)))continue;
        for(const i of h.cells)grid[i]=0;
        const leaks=flood(main,false,field)||approaches.some(i=>visits[i]===stamp);
        const pockets=[];
        if(!leaks)for(let dx=-1;dx<=b.size;dx++)for(let dy=-1;dy<=b.size;dy++){
          const i=index(b.x+dx,b.y+dy);if(grid[i]&&visits[i]===stamp)pockets.push(i);
        }
        if(pockets.length>=2){
          // Save firing tiles from the home flood while the crossing is closed.
          const cover=[];
          const builderSeats=[];
          for(let x=c.x-1;x<=c.x+c.size;x++)for(let y=c.y-1;y<=c.y+c.size;y++){
            const i=index(x,y);
            if(grid[i] && visits[i]===stamp && !haul.has(i))builderSeats.push({x:x-.5,y:y-.5});
          }
          const crossing={x:(c.cx+mineX)/2-.5,y:(c.cy+mineY)/2-.5};
          for(let x=Math.floor(crossing.x)-6;x<=crossing.x+7;x++)for(let y=Math.floor(crossing.y)-6;y<=crossing.y+7;y++){
            const cell=index(x,y),p={x:x-.5,y:y-.5};
            if(visits[cell]===stamp && grid[cell] && !haul.has(cell) && dist(p,crossing)<=5.3)
              cover.push(p);
          }
          const barracksX=b.x+.5,barracksY=b.y+.5;
          cover.sort((a,b)=>Math.abs(dist(a,crossing)-3.8)-Math.abs(dist(b,crossing)-3.8) ||
            dist(a,{x:barracksX,y:barracksY})-dist(b,{x:barracksX,y:barracksY}) || a.x-b.x || a.y-b.y);
          const unmask=cells=>{
            for(const i of cells)if(!c.cells.includes(i)&&!b.cells.includes(i)&&!h.cells.includes(i))grid[i]=1;
          };
          unmask(back);
          for(const i of lane)if(!c.cells.includes(i)&&!b.cells.includes(i)&&!h.cells.includes(i))grid[i]=1;
          flood(main,true,0);
          // A complete 2x2 footprint must fit inside the worker crossing and
          // share the connected wide route from our main to the enemy approach.
          const wide=visits[field]===stamp && enemyExits.every(i=>visits[i]===stamp) &&
            lane.some(i=>visits[i]===stamp && [i,i+1,i+stride,i+stride+1].every(j=>haul.has(j)&&grid[j]));
          flood(main,false,0);
          const open=approaches.every(i=>visits[i]===stamp);
          // Among legal walls prefer the longest Wolf route from the nearest enemy approach.
          let cost=Infinity;
          if(wide&&open)for(const enemy of approaches){
            let steps=0;
            for(let i=enemy;i!==main;i=parent[i])steps++;
            cost=Math.min(cost,steps);
          }
          for(const i of back)grid[i]=0;
          for(const i of lane)grid[i]=0;
          if(wide&&open&&cost>bestCost){
            const edge=reachableFrom(worker,h.x-1,h.y-1);
            if(edge&&dist(edge,h)<=4){
              const xy=p=>({x:p.x,y:p.y}),i=pockets[0];
              bestGap=c.gap;
              bestCost=cost;
              best={kind,cost,cover,builderSeats,House:xy(h),Den:xy(b),Castle:xy(c),pocket:{x:i%stride-.5,y:Math.floor(i/stride)-.5}};
            }
          }
        }
        for(const i of h.cells)if(!blocked.has(i))grid[i]=1;
      }
      for(const i of blocked)grid[i]=1;
    }
   }
   if(best)return best;
  }
  return null;
}


function mineRouteCosts(scout,points) {
  const from=reachableFrom(scout,home.x,home.y), costs={};
  if(from) for(const p of points) {
    const to=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
    const length=to && dist(to,p)<4 ? scope.getGroundDistance(from.x,from.y,to.x,to.y) : -1;
    costs[p.x+','+p.y]=length>=0?length:Infinity;
  }
  return costs;
}

function planDenWall(){
  const worker=workers.find(onWalkableField);
  if(!worker)return;
  const choices=expansionMines.filter(m=>mineAvailable(m)&&dist(home,pos(m))>=14&&
    enemyStarts.every(e=>dist(e,pos(m))>dist(home,pos(m))));
  const costs=mineRouteCosts(worker,choices.map(pos));
  const route=m=>costs[m.getX()+','+m.getY()]??Infinity;
  const mine=choices.filter(m=>Number.isFinite(route(m))).sort((a,b)=>route(a)-route(b)||byId(a,b))[0];
  if(!mine)return null;
  const plan=checkOpeningWall(mine,worker);
  return plan?{mine:id(mine),pocket:plan.pocket,kind:plan.kind,house:plan.House,wolvesden:plan.Den,castle:plan.Castle,placed:{}}:null;
}

function runGroundBeast() {
  const state=S.groundBeast ||= {pending:{}, jobs:scope.venibotSelection?.mines || {}, log:[]};
  const tick=Math.round(now*20);
  // Buildings are identified by registry ID. Only order comparisons need display names.
  const ofType=type=>buildings.filter(b=>b.getTypeId()===type);
  const buildName=type=>type==='snakecharmer'?scope.getCommandFromCommandName('buildsnakecharmer').name:'Build '+names[type];
  const names={house:'House', wolvesden:'Wolves Den', castle:'Castle',
    animaltestinglab:'Animal Testing Lab',
    wolf:'Wolf', snake:'Snake', worker:'Worker'};
  const busy=new Set();
  const rejected=state.rejected ||= {};
  const nearest=(list,point)=>list.slice().sort((a,b)=>dist(pos(a),point)-dist(pos(b),point)||byId(a,b))[0];

  const halls=buildings.filter(b=>['Castle','Fortress'].includes(b.getTypeName()));
  const minesForHalls=halls.filter(b=>!b.isUnderConstruction()).map(b=>({hall:b,mine:nearest(mines.filter(m=>mineAvailable(m)),pos(b))})).filter(b=>b.mine);
  const openMiner=()=>workers.filter(w=>!usedWorkers[id(w)] && !busy.has(id(w)) && !/^(Build |Repair)/.test(w.getCurrentOrderName()||''));
  if(state.wall===undefined && halls.length===1)state.wall=planDenWall();
  const wall=state.wall;
  const ownedMine=m=>halls.some(b=>dist(pos(b),pos(m))<13);
  function siteFor(type,i) {
    const available=(x,y)=>!(rejected[[type,x,y]]>tick) && scope.canBuildAt(x,y,type);
    const expand=type==='castle';
    const candidates=(expand?expansionMines:mines).filter(m=>mineAvailable(m) && (!expand || !ownedMine(m)));
    const alternate=expand && state.blockedMine?.until>tick ?
      candidates.filter(m=>id(m)!==state.blockedMine.id):candidates;
    const mine=(expand&&halls.length===1&&wall&&candidates.find(m=>id(m)===wall.mine))||nearest(alternate.length?alternate:candidates,home);
    if(!mine)return null;
    const center=expand?pos(mine):pos(halls[i%Math.max(1,halls.length)]||mine);
    const options=[];
    for(let dx=-13;dx<=13;dx++)for(let dy=-13;dy<=13;dy++) {
      const q={x:Math.round(center.x)+dx,y:Math.round(center.y)+dy};
      const gap=dist(q,center);
      if(gap<5 || gap>13 || q.x<2 || q.y<2 || q.x>=scope.getMapWidth()-4 || q.y>=scope.getMapHeight()-4)continue;
      if(scope.getHeightLevel(q.x,q.y)!==scope.getHeightLevel(center.x,center.y))continue;
      if(!expand && mines.some(m=>dist(pos(m),q)<6))continue;
      if(!available(q.x,q.y))continue;
      if(wall && !expand && dist(q,wall.castle)<8)continue;
      // Leave a lane on all four sides for reinforcements and miners.
      let penalty=0;
      if(!expand){
        const size=scope.getTypeFieldValue(type,'size');
        for(const b of buildings){
          const p=b.getBuildPosition(),n=b.getFieldValue('size');
          const clearance=Math.max(p.x-q.x-size,q.x-p.x-n,p.y-q.y-size,q.y-p.y-n);
          penalty+=Math.max(0,2-clearance)*6;
        }
      }
      options.push({q,score:gap+dist(q,home)*.08+penalty});
    }
    options.sort((a,b)=>a.score-b.score);
    for(const {q} of options){
      if(keepsPassage(q,type))return q;
      S.lastRejectedSite={time:now,type,...q};
    }
  }
  observeRaid(scope,bases,visible,now);
  // Fund the natural first, then keep two Dens producing Wolves. Against
  // Raiders upgrade the pack before mixing in fragile Snakes.
  const pressure=S.lastRaid!==undefined && now<470;
  const cfg={second:231, charm:229, lab:pressure?255:380, secondHouse:96, natural:130, ratio:2, upgrades:pressure?6:10};
  const den=typed('Wolves Den'),lairs=den.length;
  const pending=state.build;
  if(pending){
    const b=byID[pending.builder];
    if(ofType(pending.type).some(a=>dist(a.getBuildPosition(),pending.site)<1)){
      if(pending.wall)wall.placed[pending.type]=true;
      state.log.push([pending.type,tick]);delete state.build;
    }else if(!b || now-pending.since>(pending.wall&&pending.type==='castle'?40:26)){
      // Retry once after losing the builder. A dead Worker does not invalidate the pad.
      if(pending.wall && !wall.retried && scope.canBuildAt(pending.site.x,pending.site.y,pending.type)){
        wall.retried=pending.type;
        delete state.build;
      }else{
      if(pending.wall)wall.abandoned=pending.type;
      rejected[[pending.type,pending.site.x,pending.site.y]]=tick+1800;
      if(pending.type==='castle'&&!pending.wall)state.blockedMine={id:id(nearest(mines,pending.site)),until:tick+900};
      delete state.build;
      }
    }else{
      busy.add(id(b));budget-=cost(pending.type);
      if(budget>=0&&(!pending.wall||scope.canSeeField(pending.site.x,pending.site.y))&&b.getCurrentOrderName()!==buildName(pending.type) && scope.canBuildAt(pending.site.x,pending.site.y,pending.type))scope.order(buildName(pending.type),[b],pending.site);
    }
  }
  const foundations=state.foundations ||= {};
  for(const b of buildings.filter(x=>x.isUnderConstruction())){
    const left=b.getValue('buildTicksLeft'),rec=foundations[id(b)];
    if(!rec||rec.left!==left){foundations[id(b)]={left,since:now};continue;}
    if(now-rec.since<5||workers.some(w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===id(b)))continue;
    const w=nearest(openMiner(),pos(b));
    if(w){scope.order('Repair',[w],{unit:b});busy.add(id(w));rec.since=now;}
  }
  const count=t=>army.filter(u=>u.getTypeName()===t).length;
  let wolves=count('Wolf'),snakes=count('Snake');
  const live=minesForHalls.length, troops=wolves+snakes;
  const finished=type=>ofType(type).filter(b=>!b.isUnderConstruction()).length;
  const freeSlot=b=>!b.getUnitTypeNameInProductionQueAt(1);
  const queue=(b,type,action)=>{
    const price=cost(type),pop=action?0:scope.getTypeFieldValue(type,'supply');
    if(!b||busy.has(id(b))||!freeSlot(b)||price>budget||supply+pop>Math.min(cap,capacity))return false;
    scope.order(action||'Train '+names[type],[b]);budget-=price;supply+=pop;busy.add(id(b));return true;
  };
  // When both the economy and the pack are behind at five minutes,
  // fund an earlier third mine before committing gold to extra production.
  if(now>=300 && state.recoverEconomy===undefined)
    state.recoverEconomy=workers.length<=14 && troops<12;
  if(now>=300 && state.rebuild===undefined)state.rebuild=state.recoverEconomy && troops<=10;
  const rebuild=state.rebuild;
  const recover=state.recoverEconomy && !rebuild;
  const workerLimit=Math.min(rebuild?36:recover?44:36,live<2?11:live*(pressure?16:14));
  let recruits=workers.length;
  for(const b of done('Castle'))if(recruits<workerLimit&&queue(b,'worker'))recruits++;
  const underAttack=visible.some(e=>e.damage>0&&e.type!=='Worker'&&!e.building&&bases.some(b=>dist(b,e)<14));
  // The replay opens House, Den, House, natural. A Castle foundation
  // releases the opening once, even if that base is later destroyed.
  if(halls.length>=2)state.expanded=true;
  // The natural provides the next ten supply. Keep that House's gold
  // for the Charmer and Den unless the Castle is late or supply was lost.
  const naturalSupply=halls.length===2 && live===1 && capacity>=30 &&
    halls.some(b=>b.isUnderConstruction()) && now<cfg.second+10;
  const houses=typed('House').length;
  const charmer=ofType('snakecharmer').length;
  let type;
  if(!state.expanded){
    if(!houses)type='house';
    else if(!lairs && finished('house'))type='wolvesden';
    else if(lairs && houses<2 && now>=cfg.secondHouse)type='house';
    else if(lairs && houses>=2 && now>=cfg.natural && workers.length>=11)type='castle';
  }else if(halls.length===1 && workers.length>=11)type='castle';
  else if(!houses || (!naturalSupply && supply>=capacity-(live<2?3:8) && capacity<cap && houses===finished('house') && capacity>=20))type='house';
  else if(!lairs && finished('house'))type='wolvesden';
  else if(!pressure && !charmer && now>=cfg.charm)type='snakecharmer';
  else if(lairs<2 && (pressure || charmer) && now>=cfg.second && finished('house'))type='wolvesden';
  else if(lairs<2)type=null; // Wait for the opening Den timing before scaling production.
  else if(pressure && typed('Animal Testing Lab').length<(troops>=12?2:1) && now>=cfg.lab && troops>=cfg.upgrades)type='animaltestinglab';
  else if(!recover && live>=2 && lairs<(pressure?3:4) && budget>=180)type='wolvesden';
  else if(!typed('Animal Testing Lab').length && now>=(rebuild?380:cfg.lab) && finished('wolvesden')>=1)type='animaltestinglab';
  else if(live>=2 && lairs<3 && troops>=(rebuild?12:12))type='wolvesden';
  else if(halls.length<3 && workers.length>=19 && troops>=(pressure?13:recover?15:20))type='castle';
  else if(!recover && live>=3 && typed('Animal Testing Lab').length===1 && troops>=18 && budget>=240)type='animaltestinglab';
  else if(live>=2 && lairs<Math.min(recover?9:10,live*2-(recover?1:0)+(workers.length>30?2:0)) && troops>=12)type='wolvesden';
  else if(halls.length<4 && workers.length>=30 && troops>=23)type='castle';
  else if(live<3 && workers.length>28 && !underAttack && troops>16)type='castle';
  if(lairs===1 && now>=160 && type!=='house' && type!=='castle')type='wolvesden';
  if(type && !state.build){
    const price=cost(type),expand=type==='castle';
    const planned=wall && !wall.abandoned && !wall.placed[type] && wall[type];
    if(budget>=price-(expand?75:planned&&type==='house'?40:0)){
      let site=planned || siteFor(type,0);
      if(!site && !expand){
        for(let i=1;i<halls.length&&!site;i++)site=siteFor(type,i);
      }
      // The Castle crew stays assigned even while regrouping.
      const guard=scope.raidGuard;
      const builder=site&&nearest(openMiner().filter(w=>!assignedToConstruction(guard,id(w))),site);
      if(builder){
        const visible=!planned||scope.canSeeField(site.x,site.y);
        scope.order(visible&&budget>=price?buildName(type):'Move',[builder],site);
        state.build={builder:id(builder),site,type,since:now,wall:!!planned};busy.add(id(builder));budget-=price;
      }
    }else if(expand && (live===1||!underAttack) || type==='house'&&capacity-supply<3 || type==='animaltestinglab'&&troops>=7)budget=0;
  }
  const labs=done('Animal Testing Lab');
  for(const b of labs){
    if(!freeSlot(b)||troops<cfg.upgrades)continue;
    const defense=labs.length>1?b===labs[0]:scope.getUpgradeLevel('Beast Defense')<=scope.getUpgradeLevel('Beast Attack');
    const command=defense?'Beast Defense Upgrade':'Beast Attack Upgrade';
    const up=scope.getCommandFromCommandName(command).upgrade;
    const price=up.getValue('cost',scope.player,true);
    if(scope.getUpgradeLevel(defense?'Beast Defense':'Beast Attack')<up.maxLevel && price<=budget){
      scope.order(command,[b]);budget-=price;
    }
  }
  for(const d of den){
    if(d.getUnitTypeNameInProductionQueAt(1)==='Wolf')wolves++;
    if(d.getUnitTypeNameInProductionQueAt(1)==='Snake')snakes++;
  }
  for(const d of done('Wolves Den')){
    if(finished('snakecharmer')&&snakes<cfg.ratio*wolves){
      if(queue(d,'snake'))snakes++;
    }else if(queue(d,'wolf'))wolves++;
  }
  state.pending=state.build?{0:{actor:state.build.builder,site:state.build.site}}:{};
  const response=reserveBeastDefense(busy,state);
  coverNatural(state,busy);
  // Record changes of assignment so replay audits can check release.
  const ids=state.cover?.ids || [];
  const history=state.coverLog ||= [];
  if((ids.length || history.length) && history.at(-1)?.ids.join(',')!==ids.join(',')){
    history.push({tick,ids,enemy:state.cover?.enemies,wolves:state.cover?.wolves});
    if(history.length>32)history.shift();
  }
  const withdrawals=withdrawFieldArmy(state);
  response.withdrawals=withdrawals;
  const loads={};
  const miners=openMiner();
  for(const w of miners){
    const old=state.jobs[id(w)];if(old)loads[old]=(loads[old]||0)+1;
  }
  for(const w of openMiner()) {
    const choices=minesForHalls.slice().sort((a,b)=>(loads[id(a.mine)]||0)-(loads[id(b.mine)]||0) || dist(pos(w),pos(a.mine))-dist(pos(w),pos(b.mine)));
    let dest=choices.find(b=>id(b.mine)===state.jobs[id(w)]);
    if(!dest || (loads[id(dest.mine)]||0)>(loads[id(choices[0].mine)]||0)+2){
      if(dest)loads[id(dest.mine)]--;
      dest=choices[0];if(dest)loads[id(dest.mine)]=(loads[id(dest.mine)]||0)+1;
    }
    if(!dest)continue;
    const mine=id(dest.mine);

    if(w.getCurrentOrderName()!=='Mine' || state.jobs[id(w)]!==mine)scope.order('Mine',[w],{unit:dest.mine});
    state.jobs[id(w)]=mine;
  }
  const enemyStart=enemyStarts[0];
  const free=army.filter(u=>!fallingBack.has(id(u)));
  const patrol=new Set();
  patrolAirRaid(free,u=>u.getTypeName()==='Snake',(u,site,name)=>{
    patrol.add(id(u));
    S.assignment[id(u)]=name;
    move(u,site,'AMove');
  });
  const pack=free.filter(u=>!patrol.has(id(u)));
  const rush=now<300 && enemyStart && pack.every(u=>u.getTypeName()==='Wolf');
  if(rush && (now<185 || !underAttack)){
    const targetMine=null;
    const target=targetMine && !pack.some(u=>dist(pos(u),pos(targetMine))<7)?pos(targetMine):enemyStart;
    const hostile=enemyWrappers.filter(e=>e.getTypeName()==='Wolf');
    // Use the same wounded target when the pack can reach it together.
    const priority=hostile.map(e=>{
      const inReach=pack.filter(u=>dist(pos(u),pos(e))<4).length;
      return {e,score:e.getCurrentHP()/Math.max(1,inReach)};
    }).sort((a,b)=>a.score-b.score||byId(a.e,b.e));
    for(const u of pack){
      const a=pos(u);
      const near=priority.find(p=>dist(a,pos(p.e))<4)?.e || nearest(hostile,a);
      if(near && dist(a,pos(near))<9){
        if(u.getCurrentOrderName()!=='Attack'||u.getValue('targetUnit')?.id!==id(near))
          order('Attack',[u],{unit:near},1);
      }else move(u,target,'AMove');
    }
    if(pack.length&&enemyWrappers.length)controlWolves(pack,enemyWrappers,'commit');
    response.pack={state:'hunt',size:pack.length};
  }else commandBeastPack(pack,state,enemyStart,response);
  S.debug={wall,cover:state.cover,coverLog:history,lastPull:state.lastPull,lastGate:S.lastGate,lastRejectedSite:S.lastRejectedSite,phase:'Shared Beast',...response,commander:S.commander,assetDefence:S.assetDefence,forecastCalls:S.stats.predictionCalls,time:now,events:state.log,workers:workers.length,castles:halls.length};
}
runGroundBeast();
reportBeast();

function controlWolves(wolves,foes,mode){
  const distance=(u,v)=>Math.hypot(u.getX()-v.getX(),u.getY()-v.getY());
  const touch=(u,v)=>distance(u,v)-u.getEffectiveValue('radius')-v.getEffectiveValue('radius')-u.getEffectiveValue('range');
  function act(){
    const shared=['shared','pair','steady','commit'].includes(mode);
    const reach=shared && mode!=='shared'?0.55:0.2;
    const scores=new Map();
    if(shared)for(const v of foes){
      if(!v.getValue('isAlive'))continue;
      const nearby=wolves.filter(w=>w.getValue('isAlive')&&touch(w,v)<=reach).length;
      scores.set(v,v.getCurrentHP()/Math.max(1,nearby));
    }
    for(const u of wolves){
      if(fallingBack.has(id(u)) || !u.getValue('isAlive'))continue;
      const targets=foes.filter(v=>v.getValue('isAlive') && !v.getFieldValue('isFlying') && touch(u,v)<=reach);
      if(!targets.length)continue;
      if(mode==='commit' && u.getCurrentOrderName()==='Attack' &&
         targets.some(v=>v.getUnitID()===u.getValue('targetUnit')?.id))continue;
      if(mode==='rotate' && u.getCurrentHP()<u.getEffectiveValue('hp')*0.35 &&
         wolves.some(w=>w!==u&&w.getValue('isAlive')&&distance(w,u)<3&&w.getCurrentHP()>u.getCurrentHP())){
        const v=targets[0],k=3/Math.max(0.2,distance(u,v));
        const x=u.getX()+(u.getX()-v.getX())*k,y=u.getY()+(u.getY()-v.getY())*k;
        if(x>1&&y>1&&x<scope.getMapWidth()-1&&y<scope.getMapHeight()-1&&scope.positionIsPathable(Math.ceil(x),Math.ceil(y))){
          scope.order('Move',[u],{x,y});continue;
        }
      }
      const score=v=>shared?scores.get(v):v.getCurrentHP();
      const best=targets.sort((a,b)=>score(a)-score(b)||distance(u,a)-distance(u,b)||a.getUnitID()-b.getUnitID())[0];
      if(u.getValue('targetUnit')?.id!==best.getUnitID())scope.order('Attack',[u],{unit:best});
    }
  }
  act();
  if(mode!=='slow' && mode!=='steady')for(const delay of [200,400,600,800])scope.setTimeout(act,delay);
}

}
function playMech(scope){
// Bind the shared economy, construction and squad roles to the faction's producers.
// The underlying unit wrappers retain live positions, attack values and legal targets.
function mechScope(gameScope) {
  const types = {
    Barracks: 'Workshop',
    Workshop: 'Advanced Workshop',
    Archer: 'Gatling Gun',
    Catapult: 'Ballista',
    Forge: 'Forge',
  };
  const roles = Object.fromEntries(Object.entries(types).map(([role,type])=>[type,role]));
  Object.assign(roles,{Gyrocraft:'Archer',Catapult:'Catapult',Airship:'Archer'});
  const ids = Object.fromEntries(Object.entries(types).map(([role,type])=>[role.toLowerCase(),type.toLowerCase().replaceAll(' ','')]));
  const upgrades = {Damage:'Mech Attack',Armor:'Mech Defense'};
  const commands = {
    'Train Archer':'Construct Gatling Gun',
    'Construct Catapult':'Construct Ballista',
    'Attack Upgrade':'Mech Attack Upgrade',
    'Armor Upgrade':'Mech Armor Upgrade',
  };
  for(const [role,type] of Object.entries(types))commands['Build '+role]='Build '+type;
  const view=Object.create(gameScope);
  view.factionGame=gameScope;
  view.buildOrderName=type=>commands['Build '+type] || 'Build '+type;
  Object.defineProperty(view,'seven',{get:()=>gameScope.seven,set:value=>{gameScope.seven=value;}});
  function ownWrapper(unit) {
    const name=unit.getTypeName();
    const wrapper=Object.create(unit);
    wrapper.getTypeName=()=>roles[name]||name;
    wrapper.getUnitTypeNameInProductionQueAt=n=>{
      const type=unit.getUnitTypeNameInProductionQueAt(n);
      return roles[type]||type;
    };
    return wrapper;
  }
  for(const method of ['getUnits','getBuildings'])view[method]=filter=>{
    const ours=filter?.player===gameScope.getMyPlayerNumber();
    if(!ours)return gameScope[method](filter);
    const actual={...filter};
    if(filter.type)actual.type=types[filter.type]||filter.type;
    return gameScope[method](actual).map(ownWrapper);
  };
  view.canBuildAt=(x,y,type)=>gameScope.canBuildAt(x,y,ids[type]||type.replaceAll(' ',''));
  view.getTypeFieldValue=(type,field)=>gameScope.getTypeFieldValue(ids[type]||type.replaceAll(' ',''),field);
  view.getCommandFromCommandName=name=>gameScope.getCommandFromCommandName(commands[name]||name);
  view.getUpgradeLevel=name=>gameScope.getUpgradeLevel(upgrades[name]||name);
  view.order=(command,units,target,shift)=>gameScope.order(commands[command]||command,units,target,shift);
  return view;
}

function manage(scope){
var SEVEN_CONFIG = {
  commander: {
    firstAttackCastles: 3, launchSupply: 110, relaunchHeadroom: 10, retreatFraction: 0.60, releaseAtHardCap: true,
    counterattackWindow: 45, goldPerSupplyDiscount: 50, maxSupplyDiscount: 35, minCounterCombatSupply: 75,
    priority: {
      expand: ['Worker', 'Archer', 'Catapult'],
      grow: ['Worker', 'Catapult', 'Archer'],
      defend: ['Archer', 'Catapult', 'Worker'],
      attack: ['Catapult', 'Archer', 'Worker']
    }
  },
  forceRaiderOpening: false,
  emergencySecondBarracks: false,
  surplusDefenseBarracks: false,
  expansion: {lowMineGold: 1000, openingMiningBases: 3, sustainedMiningBases: 4},
  threeBaseBarracks: 4, fourBaseBarracks: 5, workersPerMine: 9, maxWorkers: 38, workerPriorityFloor: 9,
  archersPerCatapult: 5, housingLeadSeconds: 32, forgeSupply: 80, secondForgeSupply: 110,
  expansionMinWorkers: [0, 10, 20, 30], expansionMinSeconds: [0, 60, 180, 0],
  attackMinArchers: 16, attackMinCatapults: 3, attackMinSeconds: 300, gatherFraction: 0.7,
  threatRadius: 23, defenseMargin: 1.35, emergencyRatio: 1.25,
  reserveFraction: 0.10, reserveMinArmy: 16, assignmentSeconds: 9,
  retreatSurvival: 0.65, reengageSurvival: 0.82, retreatSeconds: 8,
  scoutStart: 65, scoutFrequency: 40, scoutDangerRadius: 9, scoutDuration: 28, expansionScoutDuration: 90,
  memorySeconds: 40, buildingMemorySeconds: 240,
  buildRetrySeconds: 24, stalledBuildSeconds: 5, placementBudget: 240, buildingGap: 2, rampClearance: 2,
  microMilliseconds: 500, predictionInterval: 3, maxPredictionsPerUpdate: 2,
  predictor: {horizonTicks: 100, stepTicks: 5, maxUnits: 36, lossAversion: 1.3, retreatPenalty: 18},
  debug: false, debugInterval: 10
};

// World/memory: wrappers exist only for this update. Buildings require CURRENT vision,
// since getBuildings() alone also returns previously seen buildings under fog.
function visibleEnemy(u,tick) {
  return !u.isNeutral() &&
    (u.getTypeName()==='Watchtower'?towerInSight(scope,u):scope.canSeeField(u.getX(),u.getY())) &&
    (!u.getEffectiveValue('isInvisible') || u.getValue('isDetectedUntil')>=tick);
}
function observeEnemies(){
  const enemyWrappers = scope.getUnits({enemyOf: me}).filter(u => visibleEnemy(u,Math.round(now*20))).sort(byId);
  const enemyBuildings = scope.getBuildings({enemyOf: me}).filter(u => visibleEnemy(u,Math.round(now*20))).sort(byId);
  return {enemyWrappers,enemyBuildings};
}

// Apply sightings after builder tracking has read the previous positions.
function updateEnemyMemory(visible,sightedBuildings=[]){
  const visibleIDs = {};
  visible.forEach(u => { visibleIDs[u.id] = true; S.memory[u.id] = {...u, uncertainty: 0}; });
  for(const b of sightedBuildings)if(b.getTypeId()==='watchtower')
    S.memory[id(b)].completed=!b.isUnderConstruction();
  Object.keys(S.memory).forEach(key => {
    const m = S.memory[key], age = now-m.seen;
    if (!visibleIDs[key] && ((scope.canSeeField(m.x,m.y) && m.building) || age > (m.building ? C.buildingMemorySeconds : C.memorySeconds))) delete S.memory[key];
    else {
      m.uncertainty = age * m.speed;
      if(!visibleIDs[key] && scope.canSeeField(m.x,m.y)) m.lastPositionCleared=true;
    }
  });
  const memory = Object.values(S.memory).sort((a,b) => a.id-b.id);
  return {memory,visibleIDs};
}

// The public unit wrapper exposes weapon-fire ticks and the current order.
// Latch a visible gun's aim once per launch. Later orders cannot redirect it.
function estimateCatapultImpacts(guns,units,tick,state) {
  state.impacts=state.impacts.filter(s=>s.arrival>tick);
  const friends=new Map(units.map(u=>[id(u),u]));
  state.history=state.history.filter(sample=>tick-sample.tick<=30);
  state.history.push({tick,positions:new Map(units.map(u=>[id(u),pos(u)]))});
  const observations={};
  for (const gun of guns) {
    const key=id(gun), fired=gun.getValue('tickOfLastWeaponFired');
    let aim=null;
    if (gun.getCurrentOrderName()==='Attack Ground') {
      const point=gun.getValue('target');
      if (point?.isField) aim={x:point.px,y:point.py};
    } else {
      const victim=friends.get(gun.getValue('targetUnit')?.id);
      if (victim) aim=pos(victim);
    }
    const previous=state.observations[key];
    observations[key]={tick,fired,aim};
    if (fired<tick-30 || fired>tick || previous?.fired===fired) continue;
    let landing=previous && previous.tick===fired ? previous.aim : aim;
    if (landing && gun.getCurrentOrderName()!=='Attack Ground') {
      const sample=state.history.findLast(s=>s.tick<=fired);
      landing=sample?.positions.get(gun.getValue('targetUnit')?.id) || landing;
    }
    const speed=gun.getEffectiveValue('projectileSpeed');
    if (landing && speed>0 && scope.canSeeField(landing.x,landing.y)) {
      if (fired+20*dist(pos(gun),landing)/speed<=tick) continue;
      state.impacts.push({...landing,radius:gun.getEffectiveValue('aoeRadius'),
        arrival:fired+20*dist(pos(gun),landing)/speed});
    }
  }
  state.observations=observations;
  return state.impacts.map(s=>({...s,ticksToImpact:s.arrival-tick}));
}

// The opening check and the ongoing defence use the same visible groups.
// A passing scout or ordinary miners outside our line must not trigger combat.
function workerRushCentre(local,threatened,wrappers){
  const holding = local.filter(e=>wrappers.get(e.id).getCurrentOrderName()==='Hold Position');
  const rushing = local.filter(e=>['Attack','AMove','Hold Position'].includes(wrappers.get(e.id).getCurrentOrderName()));
  return holding.find(e=>holding.filter(other=>dist(e,other)<=3).length>=3) ||
    rushing.find(e=>threatened.has(e.id) && rushing.filter(other=>dist(e,other)<=3).length>=3);
}

function workersAtForwardHouse(houses){
  return houses.some(h=>visible.filter(e=>e.type==='Worker' && dist(e,pos(h))<9).length>=3);
}

// Called before either faction issues orders. OG will allocate the actual crew.
function openingWorkerRush(){
  if(enemyWrappers.length<3)return false;
  const castles=typed('Castle');
  if(castles.length!==1 || castles[0].isUnderConstruction() || id(castles[0])!==S.startingCastleId)return false;
  const enemies=visible.filter(e=>e.type==='Worker' && !e.flying && e.damage>0);
  if(enemies.length<3)return false;
  if(workersAtForwardHouse(typed('House').filter(h=>dist(pos(h),home)>13)))return true;
  const line=workers.filter(w=>id(w)!==S.scoutId &&
    !['Attack','AMove','Hold Position'].includes(w.getCurrentOrderName())).map(w=>P.snapshot(w,now));
  const threatened=new Set(enemies.filter(e=>line.some(w=>P.edge(e,w)<=5)).map(e=>e.id));
  const local=enemies.filter(e=>dist(e,home)<13 || threatened.has(e.id));
  return !!workerRushCentre(local,threatened,new Map(enemyWrappers.map(w=>[id(w),w])));
}

// Track one miner per intruder on the main side of the opening wall.
// Only visible Workers get target orders. Keep looking at the last sighting
// briefly when a builder rounds the corner into fog.
function pursueMainBuilders(){
  const orders=[];
  planBuilderInterception(orders);
  if(orders.length)scope.traceVenibot?.('intercept',orders.map(item=>id(item.worker)).join(','));
  for(const {name,worker,target} of orders)scope.order(name,[worker],target);
}
function planBuilderInterception(orders){
  const old=S.pursuit;
  if(now>=180 || !byID[S.startingCastleId] ||
     enemyBuildings.some(b=>b.getTypeName()==='Watchtower'&&!b.isUnderConstruction()&&dist(pos(b),home)<36)){
    delete S.pursuit;
    return;
  }
  // Remember identities, never hidden positions. An attack order is a common
  // feint on the way to a tower. Leave new combat groups to Worker defence.
  const known=S.mainBuilders||(S.mainBuilders=new Set());
  const intruders=enemyWrappers.filter(u=>u.getTypeName()==='Worker'&&
    // A diver attacking a Catapult already has a dedicated siege escort.
    !(u.getCurrentOrderName()==='Attack'&&byID[u.getValue('targetUnit')?.id]?.getTypeName()==='Catapult')&&
    (known.has(id(u))||!['Attack','AMove','Hold Position'].includes(u.getCurrentOrderName())));
  if(!old&&!intruders.length)return;
  const previous=new Set(Object.values(old||{}).map(last=>last.worker));
  const wall=buildings.filter(b=>['House','Barracks','Wolves Den','Workshop'].includes(b.getTypeName()))
    .map(b=>dist(pos(b),home)).filter(r=>r>13);
  const radius=wall.length?Math.min(...wall):18;
  // A group can split around the wall and start multiple towers in fog.
  // Stay with each runner through the turn, even after the first pad appears.
  const natural=S.naturalOpening?.castle || S.groundBeast?.wall?.castle ||
    S.towerRush?.site?.castle || scope.venibotSelection?.towerSite?.castle;
  const approach=Math.max(radius,natural?dist(home,natural):26);
  const grouped=intruders.filter(e=>dist(pos(e),home)<approach).length>=2 &&
    intruders.some(e=>dist(pos(e),home)<radius);
  const next={},pool=workers.filter(w=>id(w)!==S.scoutId&&w.getCurrentHP()>40&&
    !/^(Build |Repair)/.test(w.getCurrentOrderName())&&(dist(pos(w),home)<14||previous.has(id(w))));
  for(const e of intruders){
    const q=pos(e),key=id(e),prior=old?.[key];
    const leash=grouped||known.has(key)||S.towerRush?approach:radius;
    if(dist(q,home)>leash)continue;
    known.add(key);
    const w=pool.find(w=>prior?.worker===id(w)&&!usedWorkers[id(w)]) ||
      pool.filter(w=>!usedWorkers[id(w)]&&onWalkableField(w))
        .sort((a,b)=>dist(pos(a),q)-dist(pos(b),q)||byId(a,b))[0];
    if(!w)continue;
    usedWorkers[id(w)]=true;
    // At a distant wall the builder can cross our entire sight radius
    // before the miner arrives. Intercept along its last visible heading.
    const prev=S.memory[key];
    let search=q;
    if(prev&&now-prev.seen<=1.1&&dist(q,home)>20&&dist(q,prev)>1){
      const k=10/dist(q,prev);
      const ahead={x:q.x+k*(q.x-prev.x),y:q.y+k*(q.y-prev.y)};
      if(dist(ahead,home)<dist(q,home))search=reachableFrom(w,ahead.x,ahead.y)||q;
    }
    next[key]={worker:id(w),seen:now,q:search,origin:q};
    if(w.getCurrentOrderName()!=='Attack'||w.getValue('targetUnit')?.id!==key)
      orders.push({name:'Attack',worker:w,target:{unit:e}});
  }
  for(const [key,last] of Object.entries(old||{})){
    const w=byID[last.worker];
    if(intruders.some(e=>id(e)===Number(key))||!w||usedWorkers[last.worker]||now-last.seen>14||!pool.includes(w))continue;
    // The builder may have turned after crossing the wall. Sweep one nearby
    // blind spot on the main side, then release the miner even if still in fog.
    const arrived=dist(pos(w),last.q)<2;
    if(arrived){
      if(last.swept)continue;
      let best,score=Infinity;
      for(let dx=-9;dx<=9;dx+=3)for(let dy=-9;dy<=9;dy+=3){
        const x=Math.round(last.q.x)+dx,y=Math.round(last.q.y)+dy;
        if(x<1||y<1||x>scope.getMapWidth()||y>scope.getMapHeight())continue;
        const p={x,y},gap=dist(p,home),walk=dist(p,last.q);
        if(walk>12||gap>Math.min(radius,dist(last.origin,home)+2)||scope.canSeeField(x,y))continue;
        const value=Math.abs(gap-11)+0.3*walk;
        if(value>=score||!scope.positionIsPathable(x,y)||!scope.isReachable(Math.ceil(w.getX()),Math.ceil(w.getY()),x,y))continue;
        best=p;score=value;
      }
      if(!best)continue;
      last.q=best;
      last.swept=true;
    }
    usedWorkers[last.worker]=true;
    next[key]=last;
    if(w.getCurrentOrderName()!=='Move'||now-last.seen<=1||arrived)orders.push({name:'Move',worker:w,target:last.q});
  }
  if(Object.keys(next).length)S.pursuit=next;
  else delete S.pursuit;
}

function counterattackTrade(state, totals, now, raided, window) {
  if (!totals) return 0;
  if (raided) {
    if (state.lastRaid === undefined || now - state.lastRaid > window)
      state.beforeRaid = state.lastTotals || totals;
    state.lastRaid = now;
  }
  state.lastTotals = totals;
  if (!state.beforeRaid || now - state.lastRaid > window) return 0;
  return (totals.killed - state.beforeRaid.killed) - (totals.lost - state.beforeRaid.lost);
}

// Rules run in precedence order on each strategic update. No engine orders here.
function selectCommanderObjective(previous, facts, policy) {
  if(facts.expansionMission) return {objective:'expand',reason:'escort the builder and secure the expansion'};
  if (previous?.objective === 'attack') {
    const peak = Math.max(previous.peak, facts.combatSupply);
    if (facts.combatSupply > 0 && facts.combatSupply >= peak * policy.retreatFraction)
      return {...previous, peak};
  }
  const liveSupply = facts.combatSupply + facts.workerSupply;
  const noCombatRoom = facts.cap - liveSupply < facts.cheapestCombatSupply;
  const firstReady = facts.castles >= policy.firstAttackCastles &&
    (facts.combatSupply >= policy.launchSupply || (policy.releaseAtHardCap && noCombatRoom));
  const nextReady = liveSupply >= facts.cap - policy.relaunchHeadroom;
  const discount = Math.min(policy.maxSupplyDiscount, Math.floor((facts.tradeLead || 0) / policy.goldPerSupplyDiscount));
  const counter = discount > 0 && !facts.homeThreat && facts.combatSupply >= policy.minCounterCombatSupply &&
    (facts.firstAttackSent ? !nextReady && liveSupply >= facts.cap - policy.relaunchHeadroom - discount :
      !firstReady && facts.castles >= policy.firstAttackCastles && facts.combatSupply >= policy.launchSupply - discount);
  const ready = facts.combatSupply > 0 && (counter || (facts.firstAttackSent ? nextReady : firstReady));
  const release = ready && (counter || facts.firstAttackSent || (policy.releaseAtHardCap && (facts.hardCap || noCombatRoom)));
  if (facts.expansionReady && !release) return {objective: 'expand', reason: 'secure the next mining base'};
  if (facts.missingMiners && !release) return {objective: 'grow', reason: 'understaffed mine'};
  if (!facts.firstAttackSent && facts.castles < policy.firstAttackCastles)
    return {objective: 'defend', reason: 'opening'};
  if (!ready || previous?.objective === 'attack') return {objective: 'defend', reason: 'rebuilding army'};
  const reason = counter ? 'won defensive trade' : facts.firstAttackSent ? 'near full live supply' : noCombatRoom ? 'no combat supply space' : 'army ready';
  return {objective: 'attack', reason, peak: facts.combatSupply, advancing: false};
}

// Pure bounded local model. Inputs and outputs are value records, never game objects.
function createSevenPredictor() {
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const edge = (a, b) => Math.max(0, distance(a, b) - a.radius - b.radius);
  const power = u => Math.sqrt(Math.max(0, u.hp * u.damage * 20 / Math.max(1, u.cooldown))) * (u.range > 2 ? 1.1 : 1);
  function snapshot(u, now) {
    const val = k => u.getEffectiveValue(k);
    const type = u.getTypeName();
    const lifesteal = val('lifesteal');
    const bonusTags = u.getFieldValue('dmgModifierAttributes') || [];
    const snakeAirBonus = type === 'Snake' && bonusTags.length === 1 && bonusTags[0] === 'isFlying' &&
      (u.getFieldValue('dmgModifierMultiplier') || [])[0] === 1 &&
      (u.getFieldValue('dmgModifierAddition') || [])[0] === -1.5;
    const lastHit = u.getValue('lastAttackingTick');
    return {
      id: u.getUnitID(), type, x: u.getX(), y: u.getY(), hp: u.getCurrentHP(),
      targetId: u.getValue('targetUnit')?.id,
      airDamageBonus: snakeAirBonus ? u.getFieldValue('dmgModifierAddition')[0] : 0,
      maxHP: val('hp'), regeneration: val('hpRegenerationRate'), lifesteal, damage: val('dmg'), armor: val('armor'), penetration: val('armorPenetration') || 0,
      damageFloor: val('dmgCap') || 1, radius: val('radius') || 0.5,
      range: val('range'), minRange: val('minRange') || 0, speed: (val('movementSpeed') || 0) * 20,
      cooldown: val('weaponCooldown') || 20, delay: val('weaponDelay') || 0,
      windup: lastHit >= Math.round(now * 20) - 1 ? u.getValue('hitCycle') || 0 : 0,
      ready: Math.max(0, (u.getValue('tickOfLastWeaponFired') ?? -999) + (val('weaponCooldown') || 20) - now * 20),
      projectileSpeed: val('projectileSpeed') || 0, splash: val('aoeRadius') || 0,
      seeking: !!val('isHeatSeeking'), friendlyFire: !!val('hitsFriendly'),
      flying: !!val('isFlying'), ground: !!val('canAttackGround'), air: !!val('canAttackFlying'),
      building: !!u.getFieldValue('isBuilding'), cost: val('cost') || 50,
      supported: ['Worker', 'Soldier', 'Archer', 'Wolf', 'Snake', 'Catapult', 'Watchtower', 'Watchtower (detection)', 'Castle', 'House', 'Barracks', 'Workshop', 'Forge'].indexOf(type) >= 0 &&
        (!bonusTags.length || snakeAirBonus) && !val('bouncePower') &&
        !(u.getValue('shields') || []).length && !(u.getValue('modifiers') || []).length && !(u.getFieldValue('modifiers') || []).length &&
        !val('isInvincible') && !val('hitscan') && (!lifesteal || (type === 'Wolf' && lifesteal === 0.01)) && !val('percDmg') && !val('attackConeAngle'),
      seen: now
    };
  }
  // Shared targeting policy: damage dealers first; catapults favour dense ground targets,
  // and reject shots whose impact area currently contains friendlies.
  function target(a, enemies, friends, gapBetween=edge, layout) {
    let best = null, bestScore = -Infinity;
    for (const b of enemies) {
      if (b.hp <= 0 || (b.flying ? !a.air : !a.ground)) continue;
      const d = gapBetween(a, b);
      if (a.minRange && d < a.minRange) continue;
      let score = (b.damage > 0 ? 40 : 0) - d * 3 - b.hp / Math.max(b.maxHP, 1);
      if (a.splash) {
        const hits=layout ? splashAt(a,b,enemies,friends,layout) : splashCount(a,b,enemies,friends);
        if (hits<0) continue;
        score += hits * 12;
      }
      if (d <= a.range) score += 25;
      if (score > bestScore || (score === bestScore && b.id < best.id)) { best = b; bestScore = score; }
    }
    return best;
  }
  function splashCount(a,b,enemies,friends) {
    if (a.friendlyFire) {
      for (const f of friends) if (f.hp>0 && withinRadius(f,b,a.splash+f.radius+0.35)) return -1;
    }
    let hits=0;
    for (const e of enemies) if (e.hp>0 && withinRadius(e,b,a.splash+e.radius)) hits++;
    return hits;
  }
  function splashAt(a,b,enemies,friends,layout) {
    const cache=b.splashCache || (b.splashCache={});
    if (a.friendlyFire) {
      const version=Math.max(b.moved,layout.side[1-b.side]);
      if (cache.friendVersion!==version || cache.friendRadius!==a.splash || cache.friends!==friends) {
        cache.friendVersion=version; cache.friendRadius=a.splash; cache.friends=friends;
        cache.blocked=false;
        for (let i=0;i<friends.length;i++) {
          const f=friends[i];
          if (f.hp>0 && withinRadius(f,b,a.splash+f.radius+0.35)) { cache.blocked=true; break; }
        }
      }
      if (cache.blocked) return -1;
    }
    const version=layout.side[b.side];
    if (cache.enemyVersion!==version || cache.enemyRadius!==a.splash || cache.enemies!==enemies) {
      cache.enemyVersion=version; cache.enemyRadius=a.splash; cache.enemies=enemies;
      let hits=0;
      for(let i=0;i<enemies.length;i++) {
        const e=enemies[i];
        if(e.hp>0 && withinRadius(e,b,a.splash+e.radius)) hits++;
      }
      cache.hits=hits;
    }
    return cache.hits;
  }
  // Reject by bounding box first. Use the original distance comparison near
  // the circle's boundary, where rounded squared distances can disagree.
  function withinRadius(a, b, radius) {
    const x = a.x - b.x, y = a.y - b.y;
    if (Math.abs(x) > radius || Math.abs(y) > radius) return false;
    const squared = x*x + y*y, limit = radius*radius;
    if (!Number.isFinite(limit) || Math.abs(squared-limit) <= 1e-12 * Math.max(1, limit)) return distance(a,b) <= radius;
    return squared < limit;
  }
  function canFireWhileRegrouping(a,foe,tick,enemies) {
    if (!foe || edge(a,foe)>a.range || a.ready-tick>a.delay) return false;
    // An Attack order can stand until the next one-second defense update.
    // Price the volley already aimed at this Archer over that commitment.
    const commitment=Math.max(20,a.delay);
    let incoming=0;
    for(const e of enemies) {
      if(e.hp<=0 || (e.lock?.id ?? e.guardTarget ?? e.targetId)!==a.id ||
          e.ready-tick>commitment || edge(e,a)>e.range+e.speed*commitment/20) continue;
      incoming+=Math.max(e.damageFloor,e.damage-Math.max(0,a.armor-e.penetration));
    }
    return incoming<a.hp;
  }
  // The forecast reads and mutates these fields for every simulated combat step.
  // Guards, miners and buildings arrive with different optional fields. Give the
  // simulation one layout so the hot targeting loop can read them all directly.
  function combatant(u, side) {
    return {
      side, id:u.id, type:u.type, x:u.x, y:u.y, hp:u.hp, maxHP:u.maxHP,
      radius:u.radius, speed:u.speed, flying:u.flying, building:u.building,
      damage:u.damage, air:u.air, ground:u.ground, range:u.range, minRange:u.minRange,
      splash:u.splash, friendlyFire:u.friendlyFire, projectileSpeed:u.projectileSpeed,
      seeking:u.seeking, armor:u.armor, penetration:u.penetration, damageFloor:u.damageFloor,
      airDamageBonus:u.airDamageBonus, lifesteal:u.lifesteal, regeneration:u.regeneration,
      cooldown:u.cooldown, ready:u.ready, delay:u.delay, windup:u.windup || 0, lock:u.lock,
      cost:u.cost, targetId:u.targetId, guardTarget:u.guardTarget, protectedAsset:u.protectedAsset,
      regroupPoint:u.regroupPoint, kiteToScreen:u.kiteToScreen, escapePoint:u.escapePoint,
      workerRole:u.workerRole, workSite:u.workSite, defendWorkSite:u.defendWorkSite,
      lastTarget:null, index:0, moved:0, splashCache:null
    };
  }
  function survivesEveryShot(building, own, enemy, config) {
    if (!building.building || !building.protectedAsset) return true;
    if (!(building.hp>0) || building.regeneration<0 || building.lifesteal<0 ||
        building.regroupPoint || building.escapePoint) return false;
    function damageCeiling(attacker) {
      if (!(attacker.damage>0)) return 0;
      const remaining=config.horizonTicks-Math.max(0,attacker.ready);
      const interval=Math.max(config.stepTicks,attacker.cooldown);
      const shots=Math.max(0,1+Math.floor(remaining/interval+1e-9));
      const base=attacker.damage+(building.flying ? attacker.airDamageBonus || 0 : 0);
      const hit=Math.max(0,base-Math.max(0,building.armor-attacker.penetration),attacker.damageFloor);
      return shots*hit;
    }
    let damage=0;
    for (const attacker of enemy) damage+=damageCeiling(attacker);
    // A non-seeking friendly splash shot is rejected at launch if its
    // impact circle contains a stationary friendly building. Forced targets
    // and seeking projectiles can bypass that guarantee.
    for (const attacker of own) {
      if (attacker.guardTarget || attacker.lock || (attacker.splash && attacker.friendlyFire && attacker.seeking)) {
        damage+=damageCeiling(attacker);
      }
    }
    return Math.min(building.hp,building.maxHP)>damage+1e-7*Math.max(1,damage);
  }
  function simulate(own, enemy, behavior, support, config, terrain, options) {
    const buildingLossOnly=options?.buildingLossOnly, canImprove=options?.canImprove;
    if (buildingLossOnly && own.every(b=>survivesEveryShot(b,own,enemy,config))) return {lostBuilding:false};
    const all = own.map(u => combatant(u, 0)).concat(enemy.map(u => combatant(u, 1)));
    const count=all.length;
    // The planner uses small local fights. Avoid quadratic storage if another
    // caller supplies an unbounded custom roster.
    const cacheSize=count<=64 ? count*count : 0;
    const gaps=new Float64Array(cacheSize), stamps=new Uint32Array(cacheSize);
    const layout={version:1,side:[1,1]};
    for (let i=0;i<count;i++) { all[i].index=i; all[i].moved=layout.version; }
    function cachedGap(a,b) {
      const pair=a.index*count+b.index, stamp=Math.max(a.moved,b.moved);
      if (stamps[pair]!==stamp) {
        const gap=edge(a,b);
        gaps[pair]=gap;
        stamps[pair]=stamp;
      }
      return gaps[pair];
    }
    const gapBetween=cacheSize ? cachedGap : edge;
    const initial = [0, 0];
    all.forEach(u => { initial[u.side] += u.cost * u.hp / u.maxHP; });
    const shots = [];
    let interactions = 0, blocked = false, workerSeconds = 0;
    const dt = config.stepTicks / 20;
    const move = (u, p) => {
      const d = distance(u, p), step = Math.min(d, u.speed * dt);
      if (!d) return;
      const x = u.x + (p.x - u.x) / d * step, y = u.y + (p.y - u.y) / d * step;
      if (!u.flying && terrain && !terrain(u.x, u.y, x, y)) { blocked = true; return; }
      if(x!==u.x || y!==u.y) u.moved=layout.side[u.side]=++layout.version;
      u.x = x;
      u.y = y;
    };
    const hurt = (u, a) => {
      const baseDamage = a.damage + (u.flying ? a.airDamageBonus || 0 : 0);
      const damage = Math.max(baseDamage - Math.max(0, u.armor - a.penetration), a.damageFloor);
      if (a.lifesteal && a.hp > 0) a.hp = Math.min(a.maxHP, a.hp + damage * a.lifesteal);
      const wasAlive=u.hp>0;
      u.hp = Math.max(0, u.hp - damage);
      if (wasAlive!==(u.hp>0)) layout.side[u.side]=++layout.version;
      if (buildingLossOnly && u.hp <= 0 && u.side === 0 && u.building && u.protectedAsset) buildingLost = true;
    };
    let buildingLost = buildingLossOnly && all.some(u => u.hp <= 0 && u.side === 0 && u.building && u.protectedAsset);
    const sides = [[], []], workers = [], structures = [];
    // Bound the best score this forecast can still achieve. Give it every
    // enemy kill, no further friendly damage or time off gold, and full
    // recovery for any survivor that can heal. Deaths cannot be reversed.
    function optimisticOutcome() {
      let value=0, guardLoss=0, lostBuilding=false;
      const deadWorkers=[];
      for (let i=0;i<own.length;i++) {
        const u=all[i];
        if (u.hp>0) {
          const hp=u.regeneration>0 || u.lifesteal>0 ? Math.max(u.maxHP,u.hp) : u.hp;
          value+=u.cost*hp/u.maxHP;
        } else {
          if(u.type==='Worker') deadWorkers.push(u.id);
          if(!u.building && u.type!=='Worker') guardLoss+=u.cost;
          if(u.building && u.protectedAsset) lostBuilding=true;
        }
      }
      return {losses:[initial[0]-value,initial[1]],guardLoss,lostBuilding,deadWorkers,
        workerSeconds,alive:[0,0],archerDamage:0};
    }
    const bounded=canImprove && all.every(u=>u.cost>=0 && u.hp>=0 && u.maxHP>0 &&
      u.damageFloor>=0 && !(u.regeneration<0 || u.lifesteal<0));
    for (let tick = 0; tick < config.horizonTicks; tick += config.stepTicks) {
      if (bounded && tick%40===0 && !canImprove(optimisticOutcome())) return null;
      let pending=0;
      for (let i=0;i<shots.length;i++) {
        const shot=shots[i];
        if (shot.at > tick) { shots[pending++]=shot; continue; }
        if (shot.a.splash) {
          const point = shot.a.seeking ? shot.target : shot.point;
          for (const u of all) {
            interactions++;
            if (u.hp > 0 && (u.side !== shot.a.side || shot.a.friendlyFire) && !u.flying && distance(u, point) <= shot.a.splash + u.radius) hurt(u, shot.a);
          }
        } else if (shot.target.hp > 0) hurt(shot.target, shot.a);
      }
      shots.length=pending;
      if (buildingLost) return {lostBuilding:true};
      let friendlyCount=0, enemyCount=0;
      for (let i=0;i<all.length;i++) {
        const u=all[i];
        if (u.hp>0) {
          if (u.side===0) sides[0][friendlyCount++]=u;
          else sides[1][enemyCount++]=u;
        }
      }
      sides[0].length=friendlyCount;
      sides[1].length=enemyCount;
      let raidTargets = sides[0];
      if (config.protectAssets) {
        if (!sides[1].length && !shots.length) break;
        if (!config.workerPlans || config.prioritiseBuildings) {
          workers.length = structures.length = 0;
          for (const u of sides[0]) {
            if (u.type === 'Worker') workers.push(u);
            if (u.protectedAsset) structures.push(u);
          }
          const assets = config.prioritiseBuildings && structures.length ? structures : workers.length ? workers : structures;
          if (assets.length) raidTargets = assets;
        }
      }
      for (const u of all) {
        if (u.hp <= 0) continue;
        if (u.regeneration || u.hp>u.maxHP) u.hp = Math.min(u.maxHP, u.hp + (u.regeneration || 0) * config.stepTicks);
        if (u.hp<=0) layout.side[u.side]=++layout.version;
        if (u.workerRole && u.workerRole!=='mine') workerSeconds+=dt;
        if (u.regroupPoint) {
          if(distance(u,u.regroupPoint)>0.75){
            const shot=u.kiteToScreen && u.ready-tick<=u.delay && target(u,sides[1],sides[0],gapBetween,layout);
            if(!canFireWhileRegrouping(u,shot,tick,sides[1])){
              move(u,u.regroupPoint); u.windup=0; u.lock=null;
              continue;
            }
            if (options?.compareRegroup) options.firedWhileRegrouping=true;
          }
          else u.regroupPoint=null;
        }
        if (u.escapePoint) {
          move(u,u.escapePoint);
          u.windup=0; u.lock=null;
          continue;
        }
        if (u.workerRole==='mine' || (config.protectAssets && u.damage <= 0)) continue;
        if (u.side === 0 && behavior === 'retreat' && !u.building) { move(u, support); u.windup = 0; u.lock = null; continue; }
        interactions += sides[1-u.side].length;
        const opponents = u.side === 1 ? raidTargets : sides[1];
        // A ranged unit winding up neither moves nor locks if its chosen foe
        // is in range. An in-range damage dealer earns the maximum target
        // priority and a 25-point range bonus; HP can cost it at most one.
        // Thus every out-of-range foe loses, regardless of which in-range
        // foe would win. Recheck the exact choice when the weapon can fire.
        const last=u.lastTarget;
        if (last && !u.guardTarget && !u.lock && !u.defendWorkSite &&
            u.damage>0 && u.range>=1 && (tick<u.ready || u.windup<u.delay) &&
            last.hp>0 && last.damage>0 && last.hp<=last.maxHP && opponents.includes(last)) {
          const gap=gapBetween(u,last);
          // One extra splash victim is worth 12 points, still less than the
          // range bonus. A negative hit count means the shot risks friendly fire.
          if (gap>=u.minRange && gap<=u.range && (!u.splash ||
              splashAt(u,last,opponents,sides[u.side],layout)>=Math.max(0,opponents.length-1))) {
            u.windup+=config.stepTicks;
            continue;
          }
        }
        let t = u.guardTarget && sides[0].find(a=>a.id===u.guardTarget);
        if (!t) t = u.lock && u.lock.hp > 0 ? u.lock : target(u, opponents, sides[u.side],gapBetween,layout);
        u.lastTarget=t;
        // A melee attacker approaching a guard meets a Worker already in its path.
        if (config.workerPlans && u.side===1 && t && t.type!=='Worker' && !t.building && u.range<1 && !u.lock && (!u.guardTarget || config.castleScreen)) {
          const length=distance(u,t);
          if(length>0) for(const w of sides[0]) {
            if(w.workerRole!=='fight' || edge(u,w)>u.range+u.speed*dt) continue;
            const along=((w.x-u.x)*(t.x-u.x)+(w.y-u.y)*(t.y-u.y))/length;
            const across=Math.abs((w.x-u.x)*(t.y-u.y)-(w.y-u.y)*(t.x-u.x))/length;
            if(along>0 && along<length && across<u.radius+w.radius) {t=w;break;}
          }
        }
        if (!t || u.damage <= 0) continue;
        const d = all[t.index]===t ? gapBetween(u,t) : edge(u,t);
        // Miners join when the raid reaches their work area; they do not
        // accompany a pursuing guard across the map.
        if(u.defendWorkSite && edge(u.defendWorkSite,t)>u.range+3) continue;
        const inRange = d <= u.range && d >= u.minRange;
        if (inRange || u.lock === t) {
          if (inRange && u.range < 1 && tick >= u.ready - u.delay) u.lock = t;
          if (tick >= u.ready && u.windup >= u.delay) {
            if (u.range < 1) hurt(t, u);
            else shots.push({a: u, target: t, point: u.splash && !u.seeking ? {x: t.x, y: t.y} : null, at: tick + Math.max(config.stepTicks, u.projectileSpeed ? distance(u, t) / u.projectileSpeed * 20 : 0)});
            u.lock = null;
            u.ready = tick + u.cooldown;
          }
          u.windup += config.stepTicks;
        } else {
          u.windup = 0;
          if (!u.building && (u.side === 1 || behavior === 'approach')) move(u, t);
        }
      }
    }
    if (buildingLossOnly) return {lostBuilding:buildingLost || all.some(u => u.side === 0 && u.protectedAsset && u.building && u.hp <= 0)};
    const value = [0, 0], alive = [0, 0];
    for(const u of all) {
      if(u.hp>0 && u.workSite && u.workerRole!=='mine' && u.speed>0) workerSeconds+=distance(u,u.workSite)/u.speed;
    }
    all.forEach(u => { value[u.side] += u.cost * u.hp / u.maxHP; if (u.hp > 0) alive[u.side]++; });
    const losses = initial.map((v, i) => v - value[i]);
    const position = all.filter(u => u.side === 0 && u.hp > 0 && !u.building).reduce((v, u) => v + distance(u, support), 0) / Math.max(1, alive[0]);
    const casualties = config.protectAssets ? {guardLoss:all.reduce((loss,u)=>loss+(u.side===0 && u.hp<=0 && !u.building && u.type!=='Worker'?u.cost:0),0),
      archerDamage:own.reduce((loss,u,i)=>loss+(u.type==='Archer'?Math.max(0,u.hp-all[i].hp)*u.cost/u.maxHP:0),0),
      enemyDeathsValue:all.reduce((loss,u)=>loss+(u.side===1 && u.hp<=0?u.cost:0),0),
      deadWorkers:all.filter(u=>u.side===0 && u.type==='Worker' && u.hp<=0).map(u=>u.id),
      lostBuilding:all.some(u=>u.side===0 && u.protectedAsset && u.building && u.hp<=0)} : {};
    return {behavior, losses, alive, blocked, workerSeconds, ...casualties, survival: initial[0] ? value[0] / initial[0] : 0, position,
      score: losses[1] - losses[0] * config.lossAversion - (behavior === 'retreat' ? config.retreatPenalty : 0), interactions};
  }
  function evaluate(own, enemy, support, config, terrainSafe, terrain) {
    const unsupported=own.slice(0,config.maxUnits).concat(enemy.slice(0,Math.max(0,config.maxUnits-own.length))).filter(u=>!u.supported);
    const terrainEstimate = terrain && own.length+enemy.length<=config.maxUnits && enemy.some(u => u.type === 'Wolf');
    if ((!terrainSafe && !terrainEstimate) || own.length + enemy.length > config.maxUnits || unsupported.length) {
      return {trusted: false, reason: 'terrain, unsupported mechanics or unit budget', outcomes: [], choice: 'hold',
        rejectedFor:{terrain:!terrainSafe,entities:own.length+enemy.length,overBudget:own.length+enemy.length>config.maxUnits,
          sampledUnsupportedTypes:[...new Set(unsupported.map(u=>u.type))].sort()}};
    }
    const outcomes = ['hold', 'approach', 'retreat'].map(b => simulate(own, enemy, b, support, config, terrainEstimate ? terrain : null));
    if (terrainEstimate && (!terrainSafe || outcomes.some(o=>o.blocked))) return {trusted:false,actionReliable:false,choice:'hold',outcomes,
      reason:'terrain limits pursuit and escape; conditional losses only',
      rejectedFor:{terrain:true,entities:own.length+enemy.length,overBudget:false,sampledUnsupportedTypes:[]}};
    const ranked = outcomes.slice().sort((a,b) => b.score-a.score || ['hold','approach','retreat'].indexOf(a.behavior)-['hold','approach','retreat'].indexOf(b.behavior));
    const closePursuit=own.some(a=>a.minRange>0 && enemy.some(e=>!e.building&&e.damage>0&&e.speed>=a.speed&&edge(a,e)<a.minRange+1));
    const uncertainImpact=own.some(a=>a.splash>0&&!a.seeking&&a.projectileSpeed>0&&enemy.some(e=>
      !e.building&&edge(a,e)<=a.range+2 && e.speed*distance(a,e)/a.projectileSpeed>a.splash+e.radius));
    const tower=enemy.some(e=>e.building&&e.damage>0);
    const choice=ranked[0].behavior;
    const screen = enemy.some(e=>e.type==='Wolf') && own.some(u=>u.type==='Worker') && own.some(u=>u.range>2);
    // A single Archer hit on another Archer is six gold-equivalent HP. Differences
    // inside that resolution cannot distinguish orders for these short ranged fights.
    const rangedContact=own.concat(enemy).some(u=>u.type==='Snake');
    const indistinguishable=rangedContact && ranked[0].score-ranked[1].score<=6;
    const uncertain=indistinguishable || screen || (choice==='retreat'?closePursuit:uncertainImpact);
    return {trusted:true,actionReliable:!uncertain,reason:uncertain?
      (indistinguishable?'leading forecasts within one Archer hit':screen?'Worker contact and screening depend on collision':closePursuit&&choice==='retreat'?'close pursuit limits escape forecast':tower?'splash movement near tower support':'mobile targets can leave fixed splash'):
      'bounded local damage / survival forecast',outcomes,choice};
  }
  function contactTerrainSafe(scope,center,enemies) {
    const height=(x,y)=>scope.getHeightLevel(Math.ceil(x),Math.ceil(y));
    const level=height(center.x,center.y);
    return enemies.every(e=>height(e.x,e.y)===level && [0.25,0.5,0.75].every(t=>{
      const x=Math.ceil(center.x+(e.x-center.x)*t), y=Math.ceil(center.y+(e.y-center.y)*t);
      return scope.positionIsPathable(x,y) && scope.getHeightLevel(x,y)===level;
    }));
  }
  // Bounded steps are smaller than a tile for the standard ground roster. Sample both
  // corner cells to avoid walking through a diagonally blocked gap.
  function groundSteps(scope) {
    const tiles = new Map();
    function tile(x,y) {
      x=Math.ceil(x); y=Math.ceil(y);
      const key=x+','+y;
      if (!tiles.has(key)) tiles.set(key, scope.positionIsPathable(x,y) ? scope.getHeightLevel(x,y) : null);
      return tiles.get(key);
    }
    return (x,y,nx,ny) => {
      const h=tile(x,y);
      return Math.abs(nx-x)<=1 && Math.abs(ny-y)<=1 && h!==null && Number.isInteger(h) && tile(nx,ny)===h && tile(x,ny)===h && tile(nx,y)===h;
    };
  }
  return {contactTerrainSafe, groundSteps, snapshot, target, simulate, evaluate, power, distance, edge, canFireWhileRegrouping};
}

// Scope uses one-based tiles. A diagonal requires both orthogonal steps,
// so cardinal flood fill preserves the same ground connectivity.
function perimeter(x,y,w,h,visit){
  for(let i=x;i<x+w;i++){visit(i,y-1);visit(i,y+h);}
  for(let j=y;j<y+h;j++){visit(x-1,j);visit(x+w,j);}
}

function keepsPassage(q,type){
  const w=scope.getTypeFieldValue(type,'sizeX')||scope.getTypeFieldValue(type,'size');
  const h=scope.getTypeFieldValue(type,'sizeY')||w;
  const {x,y}=q;
  const stride=(scope.seven?.mapIntel?.width ?? scope.getMapWidth())+2;
  const edges=new Set();
  perimeter(x,y,w,h,(i,j)=>{
    if(scope.positionIsPathable(i,j))edges.add(j*stride+i);
  });
  if(!edges.size)return false;
  // Keep a local route around the proposed footprint. A distant detour
  // outside the base is a poor substitute for an open exit.
  const queue=[edges.values().next().value],seen=new Set(queue);
  for(let k=0;k<queue.length;k++){
    const p=queue[k];
    edges.delete(p);
    if(!edges.size)return true;
    for(const n of [p-1,p+1,p-stride,p+stride]){
      if(seen.has(n))continue;
      seen.add(n);
      const i=n%stride,j=Math.floor(n/stride);
      if(i<x-8||i>=x+w+8||j<y-8||j>=y+h+8)continue;
      if(i>=x&&i<x+w&&j>=y&&j<y+h)continue;
      if(scope.positionIsPathable(i,j))queue.push(n);
    }
  }
  return false;
}

// Only clear an observed destructible obstruction joining the two areas.
// Never select a resource, friendly structure or unrelated neutral.
let neutralGates;
function neutralBetween(u,point){
  const from=scope.getAreaCode(Math.ceil(u.getX()),Math.ceil(u.getY()));
  const x=Math.ceil(point.x),y=Math.ceil(point.y);
  if(from<0 || scope.getAreaCode(x,y)===from)return;
  if(!neutralGates){
    neutralGates=[];
    for(const b of scope.getBuildings()){
      if(!b.isNeutral() || b.getTypeName()==='Goldmine' || b.getFieldValue('startGold') ||
        !scope.canSeeField(b.getX(),b.getY()) || !b.getValue('isAlive') ||
        b.getEffectiveValue('isInvincible'))continue;
      const p=b.getBuildPosition(),w=b.getFieldValue('sizeX')||b.getFieldValue('size');
      const areas=new Set();
      perimeter(p.x,p.y,w,b.getFieldValue('sizeY')||w,(i,j)=>{
        const a=scope.getAreaCode(i,j);
        if(a>=0)areas.add(a);
      });
      if(areas.size>1)neutralGates.push({b,areas});
    }
  }
  if(!neutralGates.length)return;
  // Orders often aim at the center of a Castle. Use its nearest approach.
  let to=scope.getAreaCode(x,y),best=Infinity;
  if(to<0){
    for(let i=x-4;i<=x+4;i++)for(let j=y-4;j<=y+4;j++){
      const a=scope.getAreaCode(i,j),d=(i-x)**2+(j-y)**2;
      if(a>=0 && (d<best || d===best && a===from)){best=d;to=a;}
    }
  }
  if(to<0 || to===from)return;
  return neutralGates.filter(g=>g.areas.has(from)&&g.areas.has(to)).map(g=>g.b)
    .sort((a,b)=>dist(pos(a),pos(u))-dist(pos(b),pos(u))||byId(a,b))[0];
}

function move(u, point, command) {
  if(command==='AMove' && u.getTypeName()!=='Worker' && !u.getFieldValue('isFlying') && u.getEffectiveValue('canAttackGround')){
    const gate=neutralBetween(u,point);
    if(gate){
      order('Attack',[u],{unit:gate},3);
      S.lastGate={time:now,id:id(gate),type:gate.getTypeName()};
      return;
    }
  }
  const p = reachableFrom(u,point.x,point.y);
  if (p) order(command || 'Move',[u],p,3);
}

// Reserve each opponent's main and first expansion even after its mine runs dry.
// Use public starts and terrain only. Attack and reconnaissance still see every mine.
function enemyOpeningMines(scope,starts,home,sites,worker,distance) {
  const blocked=new Set();
  for(const start of starts) {
    const near=sites.filter(p=>distance(p,start)<distance(p,home))
      .sort((a,b)=>distance(a,start)-distance(b,start)||a.id-b.id);
    const choices=near.filter(p=>distance(p,start)>=14);
    for(const p of near)if(distance(p,start)<14)blocked.add(p.id);
    if(!choices.length)continue;
    // Start markers and mines are occupied. Route between nearby walkable tiles.
    const from=worker && scope.getClosestReachableField(Math.ceil(worker.getX()),Math.ceil(worker.getY()),start.x,start.y);
    let best=null,cost=Infinity;
    if(from && distance(from,start)<8)for(const p of choices) {
      if(distance(from,p)>cost+5)continue;
      const to=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
      if(!to||distance(to,p)>=4)continue;
      const walk=scope.getGroundDistance(from.x,from.y,to.x,to.y);
      if(walk>=0 && (walk<cost || (walk===cost && p.id<best.id))){best=p;cost=walk;}
    }
    blocked.add((best||choices[0]).id);
  }
  return blocked;
}
function expansionExclusions() {
  const key=enemyStarts.map(p=>p.x+','+p.y).join(';')+'|'+mines.map(m=>[id(m),m.getX(),m.getY()].join(',')).join(';');
  if(S.expansionLimits?.key===key)return S.expansionLimits.blocked;
  const worker=workers.find(onWalkableField);
  const blocked=enemyOpeningMines(scope,enemyStarts,start,mines.map(m=>({...pos(m),id:id(m)})),worker,dist);
  if(worker)S.expansionLimits={key,blocked};
  return blocked;
}

// Reserve defenders only after actual armed air contact. Use native capabilities,
// since a Mech role can also represent a transport.
function patrolAirRaid(candidates, eligible, assign){
  if(visible.some(e=>e.flying && e.type!=='Bird' && e.type!=='Airship' && e.ground && e.damage>0 &&
    bases.some(b=>b.finished && dist(e,b)<22))) S.lastAirRaid=now;
  if(!(now-S.lastAirRaid<120) || candidates.length<10)return;
  const lines=bases.filter(b=>b.finished && workers.some(w=>dist(pos(w),b)<9));
  const remaining=candidates.filter(u=>eligible(u) && u.getEffectiveValue('canAttackFlying'));
  for(const site of lines.slice(0,Math.floor(candidates.length/4))){
    const name='patrol:'+site.id;
    const guard=remaining.filter(u=>dist(pos(u),site)<32).sort((a,b)=>
      Number(S.assignment[id(b)]===name)-Number(S.assignment[id(a)]===name) ||
      dist(pos(a),site)-dist(pos(b),site)||byId(a,b))[0];
    if(!guard)continue;
    remaining.splice(remaining.indexOf(guard),1);
    assign(guard,site,name);
  }
}

function sevenHandleChat(messages, objective, makeReports) {
  const prefix = 'Venibot P' + me + ' ';
  const announce = () => scope.chatMsg(prefix + 'commander objective set to ' + objective);
  if (S.chatDebug && S.chatObjective !== objective) announce();
  S.chatObjective = objective;
  let reports;
  for (const {text} of messages) {
    const command = text.trim().toLowerCase();
    if (command === 'venibot debug') {
      S.chatDebug = !S.chatDebug;
      scope.chatMsg('Venibot commander debug ' + (S.chatDebug ? 'on' : 'off'));
      if (S.chatDebug) announce();
    } else {
      const match = /^venibot (why|mines|army|spending)$/.exec(command);
      if (!match) continue;
      if (!reports) reports = makeReports();
      for (const line of reports[match[1]]) scope.chatMsg(prefix + match[1] + ': ' + line);
    }
  }
}

function sevenMineReport(minerCounts, goal) {
  const lines=[];
  const seen=new Set();
  for(const base of bases) {
    const mine=base.mine || safeBases.find(b=>b.id===base.id)?.mine ||
      mines.find(m=>dist(base,pos(m))<14 && S.surveyedMines[id(m)]?.gold===0);
    if(!mine || seen.has(id(mine))) continue;
    seen.add(id(mine));
    const gold=S.surveyedMines[id(mine)]?.gold;
    const miners=minerCounts[id(mine)] || 0;
    lines.push('Mine '+mine.getX()+', '+mine.getY()+' — '+(gold===undefined?'gold unknown':gold+' gold')+
      ', '+miners+' assigned miners'+(base.finished?'':' (Castle under construction)'));
  }
  if(!lines.length) lines.push('No active mining line.');
  if(S.pending.Castle) lines.push('Castle ordered at '+S.pending.Castle.x+', '+S.pending.Castle.y+'.');
  else if(goal && !bases.some(b=>!b.finished))
    lines.push('Seeking a mining base. '+healthyMines.size+'/'+miningGoal+' productive mines.');
  return lines;
}

function sevenSpendingReport(priority) {
  const lines=[scope.getGold()+' gold. '+Math.max(0,budget-reserved)+' spendable after orders and reservations.'];
  if(purchases.length) lines.push('Ordered this update: '+purchases.join(', ')+'.');
  if(blocking) lines.push('Build plan: '+blocking+'.');
  if(productionBlock) lines.push(productionBlock);
  else if(!purchases.length) {
    const queues=buildings.filter(b=>!b.isUnderConstruction()).map(b=>b.getUnitTypeNameInProductionQueAt(1)).filter(Boolean);
    if(queues.length) lines.push('In production: '+queues.join(', ')+'.');
    lines.push('Priority order: '+priority.join(' > ')+'.');
  }
  return lines;
}

function sevenCommanderReports() {
  const wave=S.commander;
  let why;
  if(wave.objective==='grow') why='Assign '+missingMiners+' more '+(missingMiners===1?'miner':'miners')+' to reach '+C.workersPerMine+' per mine.';
  else if(wave.objective==='expand') why=S.pending.Castle?'Castle builder en route.':'Survey the next mine and reserve '+cost('Castle')+' gold for its Castle.';
  else if(wave.objective==='attack') why=wave.reason+'. Wave has '+combatSupply+' combat supply. Regroup below '+Math.ceil(wave.peak*C.commander.retreatFraction)+'.';
  else if(wave.reason==='opening') why=done('Castle').length+'/'+C.commander.firstAttackCastles+' finished Castles for the first push.';
  else if(S.firstAttackAt===undefined) why=combatSupply+'/'+C.commander.launchSupply+' live combat supply for the first push.';
  else why=(combatSupply+workers.length*scope.getTypeFieldValue('worker','supply'))+'/'+(cap-C.commander.relaunchHeadroom)+' live supply to launch again.';
  const groups={};
  for(const role of Object.values(S.assignment)) {
    const label=role.startsWith('defend:')?'defending':role;
    groups[label]=(groups[label] || 0)+1;
  }
  const roles=Object.entries(groups).map(([label,n])=>n+' '+label);
  if(army.some(u=>id(u)===S.scoutId)) roles.push('1 scouting');
  const orders=roles.length?[roles.join(', ')+'.']:['No combat units.'];
  if(mainMembers.length) {
    const at=main.objective;
    if(main.state==='gather') orders.push('Gathering at '+Math.round(rally.x)+', '+Math.round(rally.y)+'. '+
      gathered+'/'+reachableMain.length+' reachable main units at rally. Launch requires '+Math.ceil(C.gatherFraction*reachableMain.length)+' gathered.');
    else orders.push('Main squad: '+main.state+' toward '+Math.round(at.x)+', '+Math.round(at.y)+'.');
  }
  return {why:[wave.objective+' — '+why], mines:sevenMineReport(assigned,needMiningBase),
    army:orders, spending:sevenSpendingReport(C.commander.priority[objective])};
}

function sevenRaiderReports() {
  const mine=safeBases[0]?.mine;
  const miners=workers.filter(u=>u.getCurrentOrderName()==='Mine').length;
  const raiders=own.filter(u=>u.getTypeName()==='Raider');
  const orders={};
  for(const u of raiders) {
    const action=u.getCurrentOrderName() || 'idle';
    orders[action]=(orders[action] || 0)+1;
  }
  const unit=S.raiderTransition?'Archer':'Raider';
  const archerCount=own.filter(u=>u.getTypeName()==='Archer').length;
  return {why:['Raiders — one-base opening. '+(S.raiderTransition?'Producing Archers after seeing '+S.raiderTransition.type+'. ':'')+workers.length+'/12 Workers, '+done('Barracks').length+'/2 finished Barracks.'],
    mines:sevenMineReport(mine?{[id(mine)]:miners}:{},false),
    army:[raiders.length+' Raiders. '+(S.raiderTransition?archerCount+' Archers. ':'')+Object.entries(orders).map(([action,n])=>n+' '+action).join(', ')],
    spending:sevenSpendingReport(workers.length<10?['Worker','Barracks',unit]:['Barracks',unit,'Worker'])};
}

// Per-game geometry. Only plain values survive between AI calls, never Scope wrappers.
function predictStarts(friends, known, count, mines, width, height, distance) {
  if(!count || friends.length!==known.length+count || mines.length<4) return [];
  const transforms=[
    p=>({x:width-p.x,y:height-p.y}),
    p=>({x:width-p.x,y:p.y}),
    p=>({x:p.x,y:height-p.y})
  ];
  if(width===height) transforms.push(p=>({x:p.y,y:p.x}),p=>({x:width-p.y,y:height-p.x}));
  // Bucket mines so a two-tile tolerance for hand-built maps stays cheap.
  const buckets=new Map();
  const key=(x,y)=>x+','+y;
  for(const m of mines) {
    const k=key(Math.floor(m.x/3),Math.floor(m.y/3));
    if(!buckets.has(k)) buckets.set(k,[]);
    buckets.get(k).push(m);
  }
  function matches(p) {
    const x=Math.floor(p.x/3),y=Math.floor(p.y/3);
    for(let i=x-1;i<=x+1;i++) for(let j=y-1;j<=y+1;j++)
      if(buckets.get(key(i,j))?.some(m=>distance(m,p)<=2)) return true;
    return false;
  }
  const candidates=[];
  for(const transform of transforms) {
    const points=friends.map(transform);
    if(points.some(p=>friends.some(f=>distance(p,f)<12) || !mines.some(m=>distance(m,p)<14))) continue;
    if(known.some(k=>!points.some(p=>distance(p,k)<5))) continue;
    const missing=points.filter(p=>!known.some(k=>distance(p,k)<5));
    if(missing.length!==count) continue;
    candidates.push({missing,score:mines.filter(m=>matches(transform(m))).length});
  }
  candidates.sort((a,b)=>b.score-a.score);
  const best=candidates[0];
  if(!best || best.score<mines.length*.8 || best.score-(candidates[1]?.score||0)<mines.length*.1) return [];
  return best.missing;
}

function createMapIntel(scope,home,mines,distance) {
  const width=scope.getMapWidth(),height=scope.getMapHeight(),team=scope.getMyTeamNumber();
  const allies=[],opponents=[],starts={};
  for(const n of scope.getArrayOfPlayerNumbers()) {
    const t=scope.getTeamNumber(n);
    if(!t) continue;
    (t===team?allies:opponents).push(n);
    starts[n]=scope.getStartLocationForPlayerNumber(n);
  }
  if(allies.some(n=>!starts[n])) {
    const castles=scope.getBuildings({type:'Castle',team});
    for(const n of allies) {
      const own=castles.filter(c=>c.getOwnerNumber()===n);
      if(!starts[n] && own.length===1) starts[n]={x:own[0].getX(),y:own[0].getY()};
    }
  }
  const friendly=allies.map(n=>starts[n]).filter(Boolean);
  const known=opponents.map(n=>starts[n]).filter(Boolean);
  const missing=opponents.length-known.length;
  const sites=mines.map((m,index)=>({x:m.getX(),y:m.getY(),id:m.getUnitID(),index}));
  const guesses=friendly.length===allies.length ? predictStarts(friendly,known,missing,sites,width,height,distance) : [];
  const byMine=Object.fromEntries(sites.map(m=>[m.id,m]));
  const intel={byMine,width,height,allies,opponents,starts,known,missing,guesses,observed:[],sites,
    cols:Math.ceil(width/10),rows:Math.ceil(height/10),ranks:new Map()};
  if(!friendly.length) friendly.push(home);
  for(const m of sites) m.friendlyDistance=Math.min(...friendly.map(p=>distance(p,m)));
  intel.explore=sites.filter(m=>m.friendlyDistance>=14).sort((a,b)=>b.friendlyDistance-a.friendlyDistance||a.id-b.id);
  for(const p of friendly.concat(known,guesses)) mineRanking(intel,p,distance);
  refreshMapTargets(intel,home,distance);
  return intel;
}

function mineRanking(intel,p,distance) {
  const key=p.x+','+p.y;
  if(!intel.ranks.has(key)) {
    const distances={};
    for(const m of intel.sites) distances[m.id]=distance(m,p);
    const sorted=intel.sites.slice().sort((a,b)=>distances[a.id]-distances[b.id]||a.id-b.id);
    intel.ranks.set(key,{distances,sorted,near:sorted.filter(m=>distances[m.id]<14)});
  }
  return intel.ranks.get(key);
}

function refreshMapTargets(intel,home,distance) {
  const byHome=(a,b)=>distance(a,home)-distance(b,home)||a.x-b.x||a.y-b.y;
  const targets=intel.known.concat(intel.observed.slice().sort(byHome),intel.guesses.slice().sort(byHome));
  intel.targets=targets;
  const ranks=targets.map(p=>mineRanking(intel,p,distance));
  for(const m of intel.sites) m.enemyDistance=Math.min(...ranks.map(r=>r.distances[m.id]));
  const origin=ranks[0]?.distances;
  intel.search=targets.concat(origin ? intel.sites.slice().sort((a,b)=>origin[a.id]-origin[b.id]||a.x-b.x||a.y-b.y) : intel.explore);
}

// Only markerless opponents need vision checks. A sighting is an objective,
// never proof that an expansion was the owner's original starting Castle.
function updateMapSight(intel,scope,buildings,home,distance) {
  if(!intel.missing) return;
  let changed=false;
  for(const b of buildings) {
    if(b.getTypeName()!=='Castle' || intel.starts[b.getOwnerNumber()]) continue;
    const x=b.getX(),y=b.getY();
    if(!intel.observed.some(p=>p.x===x && p.y===y)) {
      intel.observed.push({x,y});
      changed=true;
    }
  }
  for(const points of [intel.guesses,intel.observed]) {
    for(let i=points.length-1;i>=0;i--) {
      const p=points[i];
      if(!scope.canSeeField(p.x,p.y)) continue;
      if(points===intel.observed && buildings.some(b=>b.getTypeName()==='Castle' && b.getX()===p.x && b.getY()===p.y)) continue;
      points.splice(i,1);
      changed=true;
    }
  }
  if(changed) refreshMapTargets(intel,home,distance);
}

// Use reachable mine edges: the centre of a gold mine is blocked terrain.
function naturalWolfRun(scope, worker, starts, mines, speed) {
  if(!worker || !speed || starts.some(p=>!p)) return null;
  const seed={x:Math.ceil(worker.getX()),y:Math.ceil(worker.getY())};
  const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
  const edge=p=>{
    const q=scope.getClosestReachableField(seed.x,seed.y,p.x,p.y);
    return q && distance(q,p)<6 ? q : null;
  };
  const walk=(a,b)=>scope.getGroundDistanceForType(a.x,a.y,b.x,b.y,'wolf');
  const approaches=mines.map(m=>({mine:{x:m.getX(),y:m.getY()},id:m.getUnitID()}))
    .map(m=>({...m,edge:edge(m.mine)})).filter(m=>m.edge);
  const ends=starts.map((start,i)=>{
    const from=edge(start);
    if(!from) return null;
    return approaches.filter(m=>distance(start,m.mine)>=14 && distance(start,m.mine)<distance(starts[1-i],m.mine))
      .map(m=>({...m,length:walk(from,m.edge)})).filter(m=>m.length>0)
      .sort((a,b)=>a.length-b.length || a.id-b.id)[0]?.edge;
  });
  if(ends.some(p=>!p)) return null;
  const length=walk(ends[0],ends[1]);
  return length>0 ? length/speed : null;
}

function observeTwoDen() {
  if(S.reachedTwoBaseSaturation) return;
  if(workers.length>=2*C.workersPerMine && bases.length>=2) {
    const activeMines=new Set(bases.filter(b=>b.finished && b.mine).map(b=>id(b.mine)));
    if(activeMines.size>=2) {
      const miners=new Map();
      for(const w of workers) {
        if(w.getCurrentOrderName()!=='Mine') continue;
        const mine=w.getValue('goldMine')?.id;
        if(activeMines.has(mine)) miners.set(mine,(miners.get(mine)||0)+1);
      }
      if([...miners.values()].filter(count=>count>=C.workersPerMine).length>=2) {
        S.reachedTwoBaseSaturation=true;
        delete S.is2Den;
        delete S.wolfOpenings;
        return;
      }
    }
  }
  const opponents=S.wolfOpenings || (S.wolfOpenings={});
  // Assume the opponent starts its first Den at 0:40 and trains continuously.
  const denReady=40+scope.getTypeFieldValue('wolvesden','buildTime')/20;
  const trainSeconds=scope.getTypeFieldValue('wolf','buildTime')/20;
  for(const wolf of enemyWrappers) {
    if(wolf.getTypeName()!=='Wolf' || wolf.getOrigin()!=='trained') continue;
    if(!bases.some(b=>dist(b,pos(wolf))<=C.threatRadius)) continue;
    const owner=wolf.getOwnerNumber();
    const record=opponents[owner] || (opponents[owner]={arrived:new Set()});
    record.lastContact=now;
    if(S.is2Den) continue;
    record.arrived.add(id(wolf));
    if(record.travel===undefined) {
      const worker=workers.find(onWalkableField);
      if(worker) record.travel=naturalWolfRun(scope,worker,[mapIntel.starts[owner],start],
        mines,scope.getTypeFieldValue('wolf','movementSpeed')*20);
    }
    if(record.travel==null) continue;
    const oneDenArrival=denReady+record.travel+record.arrived.size*trainSeconds;
    if(now<oneDenArrival) {
      scope.traceVenibot?.('two-den',owner,record.arrived.size,oneDenArrival);
      S.is2Den={owner,time:now,arrived:record.arrived.size,travel:record.travel,oneDenArrival};
    }
  }
}

// A Wolf's target order can be issued from across the map. Keep the
// Castle builder working until the Wolf is within half a tile of biting.
function wolfNearBuilder(wolf,builder) {
  return P.edge(wolf,builder)<=wolf.range+0.5;
}
function foundationContact(worker,post,wolves){
  const a=ownSnapshots[id(worker)];
  return wolves.filter(e=>{
    if(e.type!=='Wolf' || dist(e,post)>6 || P.edge(a,e)>a.range+4)return false;
    const ally=ownSnapshots[e.targetId];
    if(!(ally && (ally.type==='Worker' || ally.type==='Archer') && P.edge(e,ally)<=e.range+2) &&
       !army.some(b=>b.getTypeName()==='Archer' && P.edge(e,ownSnapshots[id(b)])<=e.range+1))return false;
    const walk=scope.getGroundDistance(Math.ceil(a.x),Math.ceil(a.y),Math.ceil(e.x),Math.ceil(e.y));
    return dist(a,e)<2 || (walk>0 && walk<=7);
  }).sort((l,r)=>l.hp-r.hp || dist(a,l)-dist(a,r) || l.id-r.id)[0];
}
function positionCastleBuilder(builder,castle,record,wall){
  const a=pos(builder),pad=castle.getBuildPosition(),size=castle.getFieldValue('size');
  if(!wall || wall.Castle.x!==pad.x || wall.Castle.y!==pad.y)return false;
  const join=wall.Barracks,n=scope.getTypeFieldValue('barracks','size');
  const gap=(q,p,s)=>Math.hypot(Math.max(p.x-1-q.x,0,q.x-(p.x-1+s)),Math.max(p.y-1-q.y,0,q.y-(p.y-1+s)));
  const seats=(wall.builderSeats || [wall.pocket,...wall.cover]).filter(q=>gap(q,pad,size)<=.75 &&
    scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y)) &&
    scope.isReachable(Math.ceil(a.x),Math.ceil(a.y),Math.ceil(q.x),Math.ceil(q.y)));
  if(!seats.length || (!record.sideWorker && seats.some(q=>dist(a,q)<.85)))return false;
  const seat=seats.sort((l,r)=>gap(l,join,n)-gap(r,join,n) || dist(a,l)-dist(a,r))[0];
  if(dist(a,seat)<.7)return false;
  if(record.sideWorker!==id(builder)){
    record.sideWorker=id(builder);
    record.sideSince=now;
  }
  if(now-record.sideSince>12)return false;
  record.lastProgress=now;
  usedWorkers[id(builder)]=true;
  scope.order('Move',[builder],seat);
  return true;
}
function isTwoDenTower(b){
  const natural=byID[S.naturalId];
  return S.is2Den && b.getTypeName()==='Watchtower' &&
    (S.investments[id(b)]?.twoDenTower || (natural && dist(pos(b),pos(natural))<14));
}

function planWorkerDefence(cageTargets){
  const mainLine=bases.find(b=>b.finished && b.mine && dist(b,home)<3);
  const forwardHouses=mainLine && bases.length===1 ? typed('House').filter(b=>dist(pos(b),mainLine)>13) : [];
  if(mainLine && bases.length===1 && (cageTargets.size>=3 || workersAtForwardHouse(forwardHouses))) S.workerRushUntil=now+30;
  const workerRush=mainLine && bases.length===1 && now<S.workerRushUntil;
  scope.traceVenibot?.('worker-rush',!!workerRush,cageTargets.size);
  return {mainLine,forwardHouses,workerRush};
}

function releaseForwardWorkers({mainLine,forwardHouses,workerRush},buildCommand){
  const abandonedHouses=new Set(workerRush ? forwardHouses.map(id) : []);
  // Redirect a builder still walking to the wall. A placed Barracks is already paid for.
  const barracksOrder=S.pending.Barracks;
  if(workerRush && barracksOrder && dist(barracksOrder,home)>13 && !typed('Barracks').length){
    const w=byID[barracksOrder.worker];
    if(w && w.getCurrentOrderName()===buildCommand)order('Mine',[w],{unit:mainLine.mine},1);
    delete S.pending.Barracks;
  }
  if(abandonedHouses.size){
    for(const w of workers){
      if(w.getCurrentOrderName()!=='Repair' || !abandonedHouses.has(w.getValue('targetUnit')?.id))continue;
      order('Mine',[w],{unit:mainLine.mine},1);
      usedWorkers[id(w)]=true;
    }
  }
  return abandonedHouses;
}

// Hold only once an enemy is within this particular defender's melee range.
// Reserve the crew while the attackers remain near the Castle or its workforce.
function defendWorkerCages() {
  const engaged = new Set();
  const previous = S.workerCages || {};
  S.workerCages = {};
  const enemies = visible.filter(e=>e.type==='Worker' && !e.flying && e.damage>0);
  if (enemies.length<3 && !Object.keys(previous).length) return engaged;
  const wrappers = new Map(enemyWrappers.map(w=>[id(w),w]));
  const finished = bases.filter(b=>b.finished);
  if (!finished.length || !enemies.length) return engaged;
  const workforce = new Map(finished.map(b=>[b.id,[]]));
  for (const w of workers) {
    if (id(w)===S.scoutId || ['Attack','AMove','Hold Position'].includes(w.getCurrentOrderName())) continue;
    const a = ownSnapshots[id(w)];
    // Builders and newly trained Workers can be between mining assignments.
    const line = workforce.get(S.jobs[a.id]) ||
      workforce.get(finished.reduce((best,b)=>dist(a,b)<dist(a,best)?b:best).id);
    line.push(a);
  }
  for (const base of finished) {
    const threatened = new Set(enemies.filter(e=>workforce.get(base.id).some(w=>P.edge(e,w)<=5)).map(e=>e.id));
    const local = enemies.filter(e=>!engaged.has(e.id) && (dist(e,base)<13 || threatened.has(e.id)));
    const prior = previous[base.id];
    const centre=workerRushCentre(local,threatened,wrappers);
    const targets = local.filter(e=>prior?.targets.includes(e.id) || (centre && dist(e,centre)<=3));
    if (!targets.length) continue;
    const anchor = centre || targets[0];
    const crew = (prior?.crew || []).filter(wid=>byID[wid] && !usedWorkers[wid]);
    const vacancies = Math.ceil(targets.length*1.35)-crew.length;
    if (vacancies>0) {
      const recruits = workers.filter(w=>!crew.includes(id(w)) && !usedWorkers[id(w)] && id(w)!==S.scoutId &&
        (dist(pos(w),base)<13 || (threatened.has(anchor.id) && dist(pos(w),anchor)<8)) &&
        !Object.values(S.pending).some(p=>p.worker===id(w)) && !Object.values(S.repairs).some(r=>r.worker===id(w)) &&
        !/^Build |^Repair$/.test(w.getCurrentOrderName() || ''))
        .sort((a,b)=>Number(dist(pos(b),base)<13)-Number(dist(pos(a),base)<13) ||
          dist(pos(a),anchor)-dist(pos(b),anchor) || id(a)-id(b))
        .slice(0,vacancies);
      crew.push(...recruits.map(id));
    }
    if (!crew.length) continue;
    S.workerCages[base.id] = {crew, targets:targets.map(e=>e.id)};
    for (const e of targets) engaged.add(e.id);
    for (const wid of crew) {
      const worker = byID[wid], a = ownSnapshots[wid];
      const nearest = targets.reduce((best,e)=>P.edge(a,e)<P.edge(a,best) ? e : best);
      usedWorkers[wid] = true;
      if (P.edge(a,nearest)<=a.range) {
        if (worker.getCurrentOrderName()!=='Hold Position') order('Hold Position',[worker],null,1);
      } else if (worker.getCurrentOrderName()!=='Attack' || a.targetId!==nearest.id) {
        order('Attack',[worker],{unit:wrappers.get(nearest.id)},1);
      }
    }
  }
  return engaged;
}

// Capture the totals immediately before first contact, including casualties on the contact update.
// Compare local defense with partial and full relief from other squads.
function forecastBaseRelief(available) {
  if(army.length<8 || bases.filter(b=>b.finished).length<3) return null;
  const raids=bases.filter(b=>b.finished).map(base=>{
    const probe=S.perimeter;
    const warned=probe?.base===base.id && now-probe.lastContact<12;
    const radius=warned ? 33 : 22;
    const enemies=visible.filter(e=>!e.building && e.damage>0 && e.type!=='Worker' && dist(e,base)<radius &&
      (!warned || !bases.some(other=>other.finished && dist(other,e)+2<dist(base,e))));
    return {base,enemies,power:enemies.reduce((sum,e)=>sum+P.power(e),0)};
  }).filter(r=>r.enemies.length>=4).sort((a,b)=>b.power-a.power || a.base.id-b.base.id);
  const raid=raids[0];
  if(!raid) return null;
  const {base,enemies}=raid;
  if(S.relief?.base===base.id && now-S.relief.time<4) return S.relief;
  const plan={base:base.id,time:now,units:[]};
  const defenders=observations.filter(a=>a.damage>0 && a.type!=='Worker' && dist(a,base)<15);
  const localIds=new Set(defenders.map(a=>a.id));
  // Keep soldiers already in contact at a different fight on their existing task.
  const donors=available.map(u=>ownSnapshots[id(u)]).filter(a=>!localIds.has(a.id) &&
    !visible.some(e=>e.damage>0 && dist(e,base)>=22 && P.edge(a,e)<=Math.max(a.range,e.range)+2));
  if(!donors.length || enemies.some(e=>!e.supported)) return plan;
  const castle=ownSnapshots[base.id];
  const assets=workers.map(w=>ownSnapshots[id(w)]).filter(a=>dist(a,base)<11).slice(0,6)
    .map(a=>({...a,damage:0,workerRole:'mine'}));
  if(castle && !localIds.has(castle.id)) assets.push({...castle,protectedAsset:true});
  const config={...C.predictor,horizonTicks:320,stepTicks:10,protectAssets:true};
  const forecast=extra=>{
    S.stats.predictionCalls++;
    return P.simulate(defenders.concat(assets,extra),enemies,'approach',base,config);
  };
  const alone=forecast([]);
  const score=f=>f.losses[1]-f.losses[0]-50*f.deadWorkers.length-200*Number(f.lostBuilding);
  plan.local=score(alone);
  if(alone.alive[1]===0 || (plan.local>=0 && alone.alive[1]<=enemies.length/2)) return plan;
  const arrivals=[];
  for(const a of donors) {
    const tile=reachableFrom(byID[a.id],base.x,base.y);
    if(!tile || dist(tile,base)>6) continue;
    const walk=scope.getGroundDistance(Math.ceil(a.x),Math.ceil(a.y),tile.x,tile.y);
    if(walk<0) continue;
    const direct=Math.max(1,dist(a,base)),scale=Math.max(1,walk/direct);
    arrivals.push({a:{...a,x:base.x+(a.x-base.x)*scale,y:base.y+(a.y-base.y)*scale},eta:walk/a.speed});
  }
  arrivals.sort((a,b)=>a.eta-b.eta || a.a.id-b.a.id);
  let best=plan.local;
  for(const count of new Set([Math.ceil(arrivals.length/2),arrivals.length])) {
    if(!count) continue;
    const team=arrivals.slice(0,count).map(v=>v.a);
    const value=score(forecast(team));
    if(value>best) {best=value;plan.units=team.map(a=>a.id);}
  }
  plan.reinforced=best;
  // The local forecast assumes these defenders stay. Recall only the ones
  // whose previous squad destination would otherwise take them out of the fight.
  if(plan.units.length) {
    plan.hold=available.filter(u=>{
      const squad=S.squads[S.assignment[id(u)]];
      return localIds.has(id(u)) && squad?.objective && dist(squad.objective,base)>15;
    }).map(id);
  }
  return plan;
}

// Compare a rally withdrawal with advancing from the mine just defended.
function compareForwardPush(members,rally,outer) {
  const goal=enemyStarts[0];
  if(!goal || dist(rally,outer)<15) return null;
  const near=members.filter(u=>dist(pos(u),outer)<20);
  if(near.length<12 || near.length<members.length*0.65) return null;
  if(!memory.some(e=>!e.building && e.damage>0 && e.type!=='Worker' && now-e.seen<35 && dist(e,outer)<23)) return null;
  const origin=near.filter(onWalkableField).sort((a,b)=>dist(pos(a),outer)-dist(pos(b),outer))[0];
  if(!origin) return null;
  // Public mines on the same flank provide waypoints under fog.
  const sites=mines.map(pos).filter(m=>dist(m,goal)<dist(outer,goal)-12 &&
    dist(m,outer)>15 && dist(outer,m)+dist(m,goal)<dist(outer,goal)*1.2);
  sites.sort((a,b)=>dist(outer,a)-dist(outer,b));
  const route=[];
  let previous=outer;
  for(const site of sites.concat(goal)) {
    if(dist(site,goal)>=dist(previous,goal)) continue;
    const tile=reachableFrom(origin,site.x,site.y);
    if(!tile || dist(tile,site)>7) continue;
    route.push(tile); previous=tile;
  }
  if(!route.length) return null;
  const point=route[0], walk=scope.getGroundDistance(Math.ceil(origin.getX()),Math.ceil(origin.getY()),point.x,point.y);
  if(walk<=0 || walk>dist(pos(origin),point)*1.65+5) return null;
  const contacts=memory.filter(e=>e.damage>0 && !e.lastPositionCleared &&
    (e.building || now-e.seen<20) && (dist(e,outer)<23 || dist(e,point)<20));
  const team=near.map(u=>ownSnapshots[id(u)]);
  const config={...C.predictor,horizonTicks:240,stepTicks:10};
  const trade=f=>f.losses[1]-f.losses[0];
  const rallyScore=trade(P.simulate(team,contacts,'retreat',rally,config));
  const pushTrade=trade(P.simulate(team,contacts,'approach',outer,config));
  const exposed=bases.filter(b=>b.finished && b.id!==outer.id).reduce((sum,b)=>{
    const guard=army.filter(u=>!near.includes(u) && dist(pos(u),b)<16).reduce((n,u)=>n+P.power(ownSnapshots[id(u)]),0);
    return sum+Math.max(0,b.defenseDemand-b.support-guard);
  },0);
  // Value first contact at the mine at one worker, discounted for detours and uncovered bases.
  const pushScore=pushTrade+cost('Worker')-Math.max(0,walk-dist(pos(origin),point))-exposed;
  return {time:now,choice:pushScore>rallyScore?'push':'rally',base:outer.id,route,
    troops:near.length,contacts:contacts.length,rallyScore,pushScore,exposed};
}

function reassessForwardPush(travelers, push, rally) {
  const team=travelers.map(u=>ownSnapshots[id(u)]);
  let core=[];
  for(const anchor of team) {
    const nearby=team.filter(u=>dist(u,anchor)<=15);
    if(nearby.length>core.length) core=nearby;
  }
  const point=push.route[push.index];
  const contacts=visible.filter(e=>e.damage>0 &&
    (dist(e,point)<15 || core.some(u=>dist(u,e)<15)));
  const danger=bases.some(b=>b.finished && b.defenseDemand>b.support+totalPower*0.35);
  const report={time:now,core:core.length,assigned:team.length,contacts:contacts.length,point};
  if(danger || core.length<8 || core.length<team.length/2 || S.squads.main?.state==='retreat')
    return {...report,continue:false,reason:danger?'base under pressure':'squad scattered or retreating'};
  const config={...C.predictor,horizonTicks:240,stepTicks:10};
  const advance=P.simulate(core,contacts,'approach',point,config);
  const withdraw=P.simulate(core,contacts,'retreat',rally,config);
  const trade=f=>f.losses[1]-f.losses[0];
  return {...report,continue:advance.survival>=C.retreatSurvival && trade(advance)>=trade(withdraw),
    advance:trade(advance),withdraw:trade(withdraw),survival:advance.survival};
}

// Keep one mine, builder and army destination through survey, payment and construction.
function planOpeningExpansion() {
  let mission=S.expansionMission;
  // Pressure a Workshop opening with the first Catapult before sending the third builder.
  if(S.mechLine && !mission && bases.length===2 && now<440 &&
     (S.firstAttackAt===undefined || now-S.firstAttackAt<75))return null;
  const soloThird=bases.length===2 && ((S.groupedScout?.forward && S.groupedScout.handoff) ||
    (typeof canSurveyThird==='function' && canSurveyThird()));
  if(soloThird && mission?.number===3){
    mission.independentBuilder=true;
    delete mission.archerSurvey;
  }
  const archers=army.filter(u=>u.getTypeName()==='Archer');
  const earlyThird=!S.archerOpening && !S.raiderOpening && bases.length===2 && S.phase>=2 &&
    workers.length>=C.expansionMinWorkers[2] && archers.length>=C.archersPerCatapult &&
    !army.some(u=>u.getTypeName()==='Catapult');
  function dangerousRoute(site){
    const from=bases.slice().sort((a,b)=>dist(a,site)-dist(b,site))[0];
    const dx=site.x-from.x,dy=site.y-from.y;
    return memory.some(e=>{
      if(!e.damage || e.lastPositionCleared || (!e.building && now-e.seen>12))return false;
      const along=Math.max(0,Math.min(1,((e.x-from.x)*dx+(e.y-from.y)*dy)/(dx*dx+dy*dy||1)));
      return dist(e,{x:from.x+along*dx,y:from.y+along*dy})<Math.max(10,e.range+4);
    });
  }
  if(mission) {
    const site=bases.find(b=>b.mine && id(b.mine)===mission.mine);
    if(site?.finished || bases.filter(b=>b.finished).length<mission.number-1) return null;
    if(site || S.pending.Castle) return mission;
    if(mission.archerSurvey){
      if(army.some(u=>u.getTypeName()==='Catapult'))delete mission.archerSurvey;
      else if(!earlyThird || dangerousRoute(mission) || now-mission.started>45){
        if(byID[mission.builder])move(byID[mission.builder],home);
        S.nextArcherSurvey=now+25;
        return null;
      }
    }
    const mine=mines.find(m=>id(m)===mission.mine);
    if(!mine || excludedMines.has(mission.mine) || !mineAvailable(mine) ||
       memory.some(e=>buildingDeniesMine(e,mission))) mission=null;
  }
  if(!mission) {
    if(S.raiderOpening || S.pending.Castle || !bases.every(b=>b.finished)) return null;
    const survey=!soloThird && earlyThird && !(now<S.nextArcherSurvey);
    if(!soloThird && !survey && !opening.prepareExpansion()) return null;
    const sites=expansionMines.filter(m=>mineAvailable(m) && (!postOpening || !lowMine(m)) && !bases.some(b=>dist(b,pos(m))<14) &&
      !memory.some(e=>buildingDeniesMine(e,pos(m))) && homeSideMine(m)).map(m=>({...pos(m),mine:id(m)}));
    const independentBuilder=soloThird || (bases.length===1 && !S.proxyOpening && !S.archerOpening);
    const surveyor=independentBuilder ? builderNear(home,true) : army[0];
    if(!surveyor) return null;
    const costs=mineRouteCosts(surveyor,sites);
    const walk=p=>costs[p.x+','+p.y]??Infinity;
    const site=sites.filter(p=>Number.isFinite(walk(p)) && (!survey || (!dangerousRoute(p) && surveySafe(mines.find(m=>id(m)===p.mine))))).sort((a,b)=>walk(a)-walk(b)||a.mine-b.mine)[0];
    if(!site) return null;
    mission={...site,number:bases.length+1,independentBuilder};
    if(survey){mission.archerSurvey=true;mission.started=now;}
  }
  let w=byID[mission.builder];
  if(!w || usedWorkers[id(w)] || /^Build |^Repair$/.test(w.getCurrentOrderName()||'')) {
    w=builderNear(mission,true);
    mission.builder=w && id(w);
  }
  if(mission.archerSurvey && w){
    const a=pos(w);
    const group=archers.filter(b=>archers.filter(other=>dist(pos(b),pos(other))<8).length>=3);
    const lead=group.sort((l,r)=>dist(pos(l),mission)-dist(pos(r),mission))[0];
    const atSite=scope.canSeeField(mission.x,mission.y) && group.filter(b=>dist(pos(b),mission)<12).length>=3;
    const goal=atSite ? mission : lead && pos(lead);
    mission.covered=false;delete mission.waypoint;
    if(!goal)return mission;
    const steps=Math.max(1,Math.ceil(dist(a,goal)/3));
    const edge=reachableFrom(w,goal.x,goal.y);
    const walk=edge && scope.getGroundDistance(a.x,a.y,edge.x,edge.y);
    let clear=edge && dist(edge,goal)<5 && walk>=0 && walk<=dist(a,goal)*1.35+4;
    for(let i=0;clear && i<=steps;i++){
      clear=scope.canSeeField(a.x+(goal.x-a.x)*i/steps,a.y+(goal.y-a.y)*i/steps);
    }
    if(clear){mission.waypoint={x:goal.x,y:goal.y};mission.covered=atSite;}
    else if(w.getCurrentOrderName()==='Move')order('Stop',[w],null,1);
  }
  return mission;
}

// Compare whole allocations. Each forecast starts defenders at their real positions.
// An Archer sent across the map is absent from the donor's simulated fight.
function allocateDefenders(groups, previous) {
  if (groups.length < 2) return null;
  const contacts = groups.map(g => {
    const attackers = g.threats.slice(0,16);
    const assets = g.workers.slice(0,16).map(w=>({...w,damage:0}))
      .concat(g.structures.slice(0,4).map(b=>({...b,protectedAsset:true})));
    return {g,attackers,assets,pressure:attackers.reduce((sum,e)=>sum+P.power(e),0),
      routes:new Map(),costs:new Map()};
  });
  const units = new Map();
  for (const site of contacts) {
    const nearby = own.map(u=>ownSnapshots[id(u)]).filter(a=>a.type!=='Worker' && a.damage>0 &&
      dist(a,site.g.point)<36).sort((a,b)=>dist(a,site.g.point)-dist(b,site.g.point)||a.id-b.id);
    for (const a of nearby) {
      const targets = site.attackers.filter(e=>e.flying?a.air:a.ground)
        .sort((l,r)=>P.edge(a,l)-P.edge(a,r)||l.id-r.id);
      let eta=Infinity;
      for(const e of targets) {
        const gap=P.edge(a,e);
        if(gap<=a.range && gap>=a.minRange){eta=0;break;}
        const to=reachableFrom(byID[a.id],e.x,e.y);
        if(!to || dist(to,e)>a.range+a.radius+e.radius+1) continue;
        eta=Math.max(0,gap-a.range,a.minRange-gap)/Math.max(0.1,a.speed);
        break;
      }
      if(!Number.isFinite(eta)) continue;
      units.set(a.id,a);
      const continuing=Object.values(previous).some(plan=>plan.progress.some(p=>
        p.id===a.id && site.attackers.some(e=>e.id===p.target)));
      site.routes.set(a.id,{eta,continuing});
      if(site.routes.size===16) break;
    }
  }
  if(!contacts.some((s,i)=>contacts.slice(i+1).some(other=>
    Array.from(s.routes.keys()).some(k=>other.routes.has(k))))) return null;

  const guards=Array.from(units.values()).sort((a,b)=>a.id-b.id);
  function propose(balance,keep) {
    const plan=contacts.map(()=>[]);
    const strength=contacts.map(()=>0);
    for(const a of guards){
      let best=-1,lowest=Infinity;
      contacts.forEach((site,i)=>{
        const route=site.routes.get(a.id);
        if(!route) return;
        const cost=route.eta-(route.continuing?keep:0)+balance*strength[i]/Math.max(1,site.pressure);
        if(cost<lowest){lowest=cost;best=i;}
      });
      plan[best].push(a);
      strength[best]+=P.power(a);
    }
    return plan;
  }
  function cost(site,team) {
    const key=team.map(a=>a.id).join(',');
    if(site.costs.has(key)) return site.costs.get(key);
    const config={...C.predictor,horizonTicks:320,stepTicks:5,protectAssets:true};
    const fight=P.simulate(team.concat(site.assets),site.attackers,'approach',site.g.point,config);
    S.stats.predictionCalls++;
    let firstCover=16,travel=0;
    for(const a of team){
      const r=site.routes.get(a.id);
      firstCover=Math.min(firstCover,r.eta);
      travel+=r.eta*(r.continuing?0.5:1);
    }
    if(site.assets.some(b=>b.building && b.damage>0 && site.attackers.some(e=>
      (e.flying?b.air:b.ground) && P.edge(b,e)<=b.range))) firstCover=0;
    const value=100*fight.deadWorkers.length+160*Number(fight.lostBuilding)+fight.losses[0]-
      0.35*fight.losses[1]+firstCover*Math.min(10,site.assets.length)+travel;
    site.costs.set(key,value);
    return value;
  }
  let best,minimum=Infinity;
  for(const [balance,keep] of [[0,4],[5,3],[12,2],[5,0]]){
    const plan=propose(balance,keep);
    const score=plan.reduce((sum,team,i)=>sum+cost(contacts[i],team),0);
    if(score<minimum){minimum=score;best=plan;}
  }
  return new Map(groups.map((group,i)=>[group,new Set(best[i].map(a=>a.id))]));
}

// Keep the same bows on a Raider that has entered the main, even between hits.
function pursueMainRaider() {
  const guards = new Set();
  const main = bases.find(b => b.id === S.startingCastleId);
  let chase = S.mainRaider;
  let target = chase && visible.find(e => e.id === chase.target);
  const newIntruder = !target && main && visible.some(e=>e.type==='Raider' && dist(e,main)<=16);
  if (!main || (target ? dist(target,main) > 30 : chase && (now-chase.seen > 30 || newIntruder))) {
    delete S.mainRaider;
    chase = target = null;
  }
  if (!main) return guards;
  if (!chase) {
    target = visible.filter(e => e.type === 'Raider' && dist(e,main) <= 16)
      .sort((a,b) => dist(a,main)-dist(b,main) || a.id-b.id)[0];
    if (!target) return guards;
    chase = S.mainRaider = {target:target.id, x:target.x, y:target.y, guards:[]};
  }
  if (target) {
    delete chase.sweep;
    const step = dist(chase,target);
    if (step > .5) {
      const lookAhead = Math.min(6,step*3);
      const point = {x:target.x+(target.x-chase.x)*lookAhead/step,y:target.y+(target.y-chase.y)*lookAhead/step};
      chase.search = dist(point,main) <= 30 ? point : null;
    }
    Object.assign(chase,{x:target.x,y:target.y,seen:now});
  }
  const bows = army.filter(u => u.getTypeName() === 'Archer' && dist(pos(u),main) <= 36)
    .sort((a,b) => Number(chase.guards.includes(id(b)))-Number(chase.guards.includes(id(a))) ||
      dist(pos(a),chase)-dist(pos(b),chase) || byId(a,b));
  const projection = chase.search || chase;
  let search = projection;
  if (!target && bows.length) {
    // A clear projected tile only rules out that tile. Check reachable pockets
    // around the escape route, remembering which tiles the guards have cleared.
    const sweep = chase.sweep ||= {cleared:{}, orders:{}};
    const lead=pos(bows[0]), candidates=[];
    search = null;
    const cx = Math.round(projection.x), cy = Math.round(projection.y);
    const {width,height}=mapIntel;
    for (let dx=-12; dx<=12; dx++) for (let dy=-12; dy<=12; dy++) {
      const x=cx+dx, y=cy+dy, key=x+','+y;
      if (x<1 || y<1 || x>=width-1 || y>=height-1 ||
          dx*dx+dy*dy>144 || sweep.cleared[key]) continue;
      if (scope.canSeeField(x,y)) { sweep.cleared[key]=true; continue; }
      const point={x,y};
      if (dist(point,main)<=30 && scope.positionIsPathable(x,y)) {
        candidates.push({point,key,score:dist(point,projection)+.25*dist(point,lead)});
      }
    }
    candidates.sort((a,b)=>a.score-b.score || a.point.x-b.point.x || a.point.y-b.point.y);
    let routesTested=0;
    for (const {point,key} of candidates) {
      if (!scope.isReachable(Math.ceil(lead.x),Math.ceil(lead.y),point.x,point.y)) continue;
      // Resume with the remaining points next update if several lie across a cliff.
      if (routesTested++ === 8) { search=projection; break; }
      const route=scope.getGroundDistance(lead.x,lead.y,point.x,point.y);
      if (route>0 && route<=dist(lead,point)+10) { search=point; break; }
      sweep.cleared[key]=true;
    }
    if (!search) { delete S.mainRaider; return guards; }
  }
  chase.guards = bows.slice(0,3).map(id);
  const foe = target && enemyWrappers.find(u => id(u) === target.id);
  for (const uid of chase.guards) {
    const u = byID[uid];
    guards.add(uid);
    if (foe) {
      if (u.getCurrentOrderName() !== 'Attack' || u.getValue('targetUnit')?.id !== chase.target)
        combatOrder('Attack',[u],{unit:foe});
    } else {
      const key=search.x+','+search.y;
      if (chase.sweep.orders[uid]!==key || u.getCurrentOrderName()!=='AMove') {
        combatOrder('AMove',[u],search);
        chase.sweep.orders[uid]=key;
      }
    }
  }
  return guards;
}

// Reserve the response before either opening assigns scouts, escorts or raiders.
function defendAssets(reserved,{contacts=visible,wallActive=lightWolfWall,canHelp=canScreenWolf}={}) {
  const previous = S.assetDefence || {};
  S.assetDefence = {};
  S.evacuatingWorkers = {};
  S.guardTargets = {};
  const assigned = new Set(mainRaiderGuards), managedWorkers = new Set(), handled = new Set(reserved?.handled);
  for (const uid of assigned) S.guardTargets[uid] = S.mainRaider.target;
  if(reserved)for(const uid of reserved.claimed)assigned.add(uid);
  const result = {assigned, managedWorkers, handled, archers:[], assisting:new Set(), coveredContacts:new Set(), confirmedContacts:new Set(), miningLines:[]};
  if(wallActive) {
    for(const wolf of wallWolves) {
      handled.add(wolf.id);
      result.confirmedContacts.add(wolf.id);
    }
    return result;
  }
  const workSites = S.pullWorkSites || (S.pullWorkSites = {});
  for (const key of Object.keys(workSites)) {
    const w = byID[key];
    if (!w || (w.getCurrentOrderName() === 'Mine' && (dist(pos(w),workSites[key]) < 3 ||
      mines.some(m => id(m) === S.jobMines[key] && dist(pos(w),pos(m)) < 3)))) delete workSites[key];
  }
  const enemyById = new Map(enemyWrappers.concat(enemyBuildings).map(u=>[id(u),u]));
  // A guard can meet the raid just ahead of the miners it protects.
  const localGuards=new Map(own.map(u=>ownSnapshots[id(u)])
    .filter(a=>a.type!=='Worker' && a.damage>0 && bases.some(b=>b.finished && dist(a,b)<16)).map(a=>[a.id,a]));
  const focusedGuard=e=>localGuards.get(enemyById.get(e.id).getValue('targetUnit')?.id);
  S.guardForecasts={};
  function planMeleeGuard(guard,contact){
    const miners=workers.filter(w=>!usedWorkers[id(w)] && !/^Build |^Repair$/.test(w.getCurrentOrderName()||''))
      .map(w=>ownSnapshots[id(w)]).filter(a=>dist(a,guard)<16)
      .sort((a,b)=>dist(a,guard)-dist(b,guard)||a.id-b.id);
    const cover=miners.find(a=>!workSites[a.id]);
    if(!cover || contact.length>16 || dist(guard,cover)<=1) return null;
    const point=reachableFrom(byID[guard.id],cover.x,cover.y);
    if(!point || dist(point,cover)>2) return null;
    const support=observations.filter(a=>a.id!==guard.id && a.type!=='Worker' && a.damage>0 && dist(a,guard)<16);
    if(support.length+miners.length>24) return null;
    const helpers=miners.map(a=>({...a,defendWorkSite:a}));
    const enemies=contact.map(e=>({...e,guardTarget:focusedGuard(e)?.id}));
    const config={...C.predictor,horizonTicks:320,stepTicks:5,protectAssets:true,workerPlans:true};
    const forecast=unit=>P.simulate([unit,...helpers,...support],enemies,'approach',point,config);
    const cost=f=>f.losses[0]-f.losses[1]+f.guardLoss+50*f.deadWorkers.length-f.enemyDeathsValue;
    const fight=forecast(guard);
    S.stats.predictionCalls++;
    const decision=S.guardForecasts[guard.id]={fight:cost(fight),regroup:null,choice:'engage'};
    if(decision.fight<=0 && !fight.guardLoss) return decision;
    decision.regroup=cost(forecast({...guard,regroupPoint:point}));
    S.stats.predictionCalls++;
    if(decision.regroup<decision.fight) decision.choice='regroup';
    if(decision.choice!=='engage') decision.point=point;
    return decision;
  }
  for(const guard of localGuards.values()){
    if(guard.range>=1) continue;
    const targetId=byID[guard.id].getValue('targetUnit')?.id;
    const contact=contacts.filter(e=>e.damage>0 && e.ground && P.edge(guard,e)<Math.max(5,e.range+2));
    if(!contact.some(e=>e.id===targetId || focusedGuard(e)?.id===guard.id)) continue;
    const decision=planMeleeGuard(guard,contact);
    if(decision?.point){
      move(byID[guard.id],decision.point);
      assigned.add(guard.id);S.guardTargets[guard.id]=targetId || contact[0].id;
    }
  }
  const hostiles = contacts.filter(e => !handled.has(e.id) && e.damage > 0 && e.ground && (e.type !== 'Worker' ||
    focusedGuard(e) || ['Attack','AMove'].includes(enemyById.get(e.id).getCurrentOrderName())));
  if (!hostiles.length) return result;
  const structures = buildings.map(u=>ownSnapshots[id(u)] || P.snapshot(u,now));
  const assets = workers.map(w=>ownSnapshots[id(w)]).concat(structures);
  const injuries = new Map();
  for (const a of assets) {
    const hit=byID[a.id].getLastAttack();
    if(hit && now-hit.time<3) injuries.set(a.id,hit);
  }
  const groups=[];
  for (const e of hostiles) {
    let victim, best=Infinity;
    const currentTarget=enemyById.get(e.id).getValue('targetUnit')?.id;
    for (const a of assets) {
      // A pursuing Worker cannot move the site it was pulled to defend.
      if (workSites[a.id] && dist(workSites[a.id],e) > 12) continue;
      const gap=P.edge(e,a)-e.range;
      if (gap>(e.flying?12:6)) continue;
      const injury=injuries.get(a.id);
      const score=gap-(injury && dist(injury,e)<4 ? 7:0)-(a.id===currentTarget?4:0);
      if(score<best || (score===best && a.id<victim.id)){best=score;victim=a;}
    }
    const guard=focusedGuard(e);
    if(guard && P.edge(e,guard)<=e.range+2) {victim=guard;best=Math.min(best,0);}
    if(!victim && e.type==='Wolf') {
      victim=Array.from(localGuards.values()).filter(a=>a.type==='Archer' && P.edge(e,a)<a.range+2)
        .sort((a,b)=>dist(e,a)-dist(e,b)||a.id-b.id)[0];
    }
    if(!victim) continue;
    let g=groups.find(other=>dist(other.point,victim)<11);
    if(!g){g={point:victim, threats:[], workers:[], structures:[], urgency:best};groups.push(g);}
    g.threats.push(e);g.urgency=Math.min(g.urgency,best);
    handled.add(e.id);
    const base=nearestThreatBase[e.id];
    if(base) base.defenseDemand-=observedPower(e);
  }
  if(!groups.length) return result;
  // Assign each asset once, including mines between two simultaneous fights.
  for(const a of assets) {
    const g=groups.filter(site=>site.threats.some(e=>P.edge(e,a)<=e.range+(e.flying?13:9)))
      .sort((x,y)=>dist(x.point,a)-dist(y.point,a)||x.point.id-y.point.id)[0];
    if(g) (a.building?g.structures:g.workers).push(a);
  }
  groups.sort((a,b)=>a.urgency-b.urgency || b.workers.length-a.workers.length || a.point.id-b.point.id);
  const allocation=allocateDefenders(groups,previous);
  const distances=new Map();
  function walkFrom(unit,tile) {
    const x=Math.ceil(unit.x), y=Math.ceil(unit.y);
    const key=x+','+y+','+tile.x+','+tile.y;
    if(!distances.has(key)) distances.set(key,scope.getGroundDistance(x,y,tile.x,tile.y));
    return distances.get(key);
  }
  // getGroundDistance uses the Soldier footprint and can substitute a nearby
  // endpoint. Only use a straight-line lower bound when the endpoint is exact.
  const offsets=scope.getTypeFieldValue?.('soldier','circleOffsets');
  const groundFootprint=Array.isArray(offsets) && offsets.length &&
    scope.getTypeFieldValue('soldier','size')<=1 && !scope.getTypeFieldValue('soldier','isFlying') &&
    !scope.getTypeFieldValue('soldier','noCollision');
  const clearEndpoints=new Map();
  function walkLowerBound(unit,tile) {
    const x=Math.ceil(unit.x), y=Math.ceil(unit.y);
    if(!groundFootprint || !scope.positionIsPathable || !scope.isReachable(x,y,tile.x,tile.y)) return 0;
    const key=tile.x+','+tile.y;
    if(!clearEndpoints.has(key)) clearEndpoints.set(key,offsets.every(([dx,dy])=>
      scope.positionIsPathable(Math.ceil(tile.x+dx),Math.ceil(tile.y+dy))));
    // Allow for roundoff in the sum of the exact path's segment lengths.
    return clearEndpoints.get(key) ? Math.max(0,Math.hypot(tile.x-x,tile.y-y)-1e-7) : 0;
  }
  for(const g of groups) {
    const nearestEnemy=a=>Math.min(...g.threats.map(e=>P.edge(e,a)-e.range));
    const priority=(a,b)=>nearestEnemy(a)-nearestEnemy(b)||a.hp-b.hp||a.id-b.id;
    g.workers.sort(priority);g.structures.sort(priority);
    const contact=g.threats.slice().sort((a,b)=>dist(a,g.point)-dist(b,g.point)||a.id-b.id);
    const previousPlan=previous[contact.reduce((v,e)=>Math.min(v,e.id),Infinity)];
    const stalled=new Set((previousPlan?.progress || []).filter(p=>now-p.since>=4).map(p=>p.id));
    const candidates=own.map(u=>ownSnapshots[id(u)]).filter(a=>a.type!=='Worker' && a.damage>0 && !assigned.has(a.id) &&
      (!allocation || allocation.get(g).has(a.id)) &&
      dist(a,g.point)<36 && contact.some(e=>e.flying?a.air:a.ground))
      .sort((a,b)=>Number(stalled.has(a.id))-Number(stalled.has(b.id)) || nearestEnemy(a)/a.speed-nearestEnemy(b)/b.speed || a.id-b.id)
      .filter(a=>contact.some(e=>{
        if(P.edge(a,e)<=a.range) return true;
        const to=reachableFrom(byID[a.id],e.x,e.y);
        return to && dist(to,e)<=a.range+a.radius+e.radius+1;
      })).slice(0,16);
    // Fixed bounds keep multiplayer work deterministic. An unsampled Worker
    // prevents a partial loss forecast from authorising a site-wide withdrawal.
    const miners=g.workers.slice(0,16);
    const staticAssets=g.structures.slice(0,4).map(a=>({...a,protectedAsset:true}));
    const opponents=contact.slice(0,16).map(e=>({...e,guardTarget:focusedGuard(e)?.id}));
    const ground=contact.filter(e=>!e.flying);
    const config={...C.predictor,horizonTicks:320,stepTicks:5,protectAssets:true,workerPlans:!!ground.length};
    const castle=bases.filter(b=>b.id!==S.startingCastleId && contact.some(e=>e.type==='Wolf' && dist(e,b)<20))
      .sort((a,b)=>dist(a,g.point)-dist(b,g.point))[0];
    const castleScreen=!!castle && candidates.some(a=>a.type==='Archer');
    const pursued=new Set();
    if(castleScreen) {
      config.castleScreen=true;
      if(!staticAssets.some(a=>a.id===castle.id)) staticAssets.push({...structures.find(a=>a.id===castle.id),protectedAsset:true});
      for(const e of opponents) {
        const target=enemyById.get(e.id).getValue('targetUnit')?.id;
        if(target===castle.id || candidates.some(a=>a.id===target)) e.guardTarget=target;
        if(e.damage>0 && target) pursued.add(target);
      }
    }
    const buildingUnderAttack=staticAssets.some(a=>injuries.has(a.id) ||
      contact.some(e=>enemyById.get(e.id).getValue('targetUnit')?.id===a.id));
    let calls=0;
    const fallbackPoints=new Map(), meetingPoints=new Map();
    let meeting=null, helpers=[];
    const regroupResults=new Map(), regroupBuildingLosses=new Map();
    const forecast=(count,fighters=[],escapes=new Map(),posture='engage',competitive)=>{
      const comparable=!escapes.size && (posture==='kite' || posture==='regroup');
      const key=comparable ? count+':'+fighters.join(',') : null;
      if (posture==='regroup' && regroupResults.has(key)) return regroupResults.get(key);
      const crew=miners.concat(helpers.filter(a=>!miners.includes(a))).map(a=>({...a,workerRole:fighters.includes(a.id)||castleScreeners.has(a.id)?'fight':escapes.has(a.id)?'escape':'mine',
        regroupPoint:posture==='meet' && fighters.includes(a.id)?meeting:null,
        escapePoint:escapes.get(a.id)?.point,workSite:workSites[a.id] || a}));
      const guards=candidates.slice(0,count).map(a=>stalled.has(a.id)?{...a,ready:Math.max(a.ready,80)}:a);
      const points=posture==='meet'?meetingPoints:fallbackPoints;
      const formation=posture==='engage'?guards:guards.map(a=>points.has(a.id) && (!castleScreen || pursued.has(a.id))?
        {...a,regroupPoint:points.get(a.id),kiteToScreen:posture!=='regroup'}:a);
      const ownSide=formation.concat(crew,staticAssets);
      let checkedBuilding=false, buildingLost=false;
      function buildingFirstLoss() {
        if (checkedBuilding) return buildingLost;
        checkedBuilding=true;
        if (posture==='regroup' && regroupBuildingLosses.has(key)) {
          buildingLost=regroupBuildingLosses.get(key);
          return buildingLost;
        }
        const options={buildingLossOnly:true,compareRegroup:comparable && posture==='kite'};
        calls++;
        buildingLost=P.simulate(ownSide,opponents,'approach',g.point,{...config,prioritiseBuildings:true},null,options).lostBuilding;
        if(options.compareRegroup && !options.firedWhileRegrouping) regroupBuildingLosses.set(key,buildingLost);
        return buildingLost;
      }
      // Only resolve a building-first attack mid-forecast if its answer can
      // eliminate this alternative right now. Both outcomes otherwise continue.
      const needsBuildingCheck=buildingUnderAttack && crew.length;
      const stillCompetitive=competitive && needsBuildingCheck ? f=>
        competitive(f) && (f.lostBuilding || competitive({...f,lostBuilding:true}) || !buildingFirstLoss()) : competitive;
      const options={canImprove:stillCompetitive,compareRegroup:comparable && posture==='kite'};
      calls++;
      const fight=P.simulate(ownSide,opponents,'approach',g.point,config,null,options);
      if (!fight) return null;
      const lostInOrdinaryFight=fight.lostBuilding;
      if(needsBuildingCheck && !fight.lostBuilding) {
        // The building-first attack can only add a loss. If the optimistic
        // score already loses, this variant cannot affect either decision.
        if (competitive && !competitive(fight)) return null;
        fight.lostBuilding=buildingFirstLoss();
      }
      // Kiting differs from regrouping only when a guard stays to fire. If
      // neither attack forecast took that branch, its result is exact for both.
      if(options.compareRegroup && !options.firedWhileRegrouping &&
          (lostInOrdinaryFight || !buildingUnderAttack || !crew.length || regroupBuildingLosses.has(key))) {
        regroupResults.set(key,fight);
      }
      return fight;
    };
    const cleared=f=>!f.alive[1] && !f.deadWorkers.length && !f.lostBuilding && !f.guardLoss;
    let required=candidates.length, mining=forecast(required);
    if(cleared(mining)){
      let lo=0,hi=required;
      while(lo<hi){
        const mid=Math.floor((lo+hi)/2), f=forecast(mid);
        if(cleared(f)){hi=mid;mining=f;} else lo=mid+1;
      }
      required=lo;
    }
    const selected=candidates.slice(0,required), progress=[];
    let engaging=0,inRange=0;
    for(const a of selected){
      const u=byID[a.id];
      const target=P.target(a,contact,observations);
      if(!target) continue;
      const gap=P.edge(a,target);
      const last=u.getValue('tickOfLastWeaponFired');
      const old=previousPlan?.progress.find(p=>p.id===a.id && p.target===target.id);
      // Confirm that this unit fired on this assignment, or is closing range.
      const fired=old && last>old.last && u.getValue('targetUnit')?.id===target.id;
      if(fired) engaging++;
      if(gap<=a.range) inRange++;
      const since=!old || fired || gap<old.best-0.5 ? now:old.since;
      progress.push({id:a.id,target:target.id,last,best:since===now?gap:old.best,since});
      assigned.add(a.id);S.guardTargets[a.id]=target.id;
      if(a.type==='Archer') {
        result.archers.push({a,target,victim:enemyById.get(target.id),contact,point:g.point,stalled:stalled.has(a.id)});
        continue;
      }
      if(gap<a.minRange || (stalled.has(a.id) && gap>a.range)) {
        const step=gap<a.minRange?{x:a.x+(a.x-target.x),y:a.y+(a.y-target.y)}:target;
        move(u,step);
      } else order('Attack',[u],{unit:enemyById.get(target.id)},2);
    }
    const bows=selected.filter(a=>a.type==='Archer');
    if(bows.length && ground.length) {
      const lead=bows[0];
      let shortest=Infinity,line,screenMine,bestIndex=Infinity;
      const lanes=[];
      for(const base of bases.filter(b=>b.finished && b.mine)) {
        const mine=pos(base.mine), lane={x:(base.x+mine.x)/2,y:(base.y+mine.y)/2};
        const tile=reachableFrom(byID[lead.id],lane.x,lane.y);
        if(!tile || dist(tile,lane)>3) continue;
        lanes.push({tile,mine:base.mine,bound:walkLowerBound(lead,tile),index:lanes.length});
      }
      lanes.sort((a,b)=>a.bound-b.bound || a.index-b.index);
      for(const lane of lanes) {
        if(lane.bound>shortest) break;
        const walk=walkFrom(lead,lane.tile);
        if(walk>=0 && (walk<shortest || (walk===shortest && lane.index<bestIndex))) {
          shortest=walk;bestIndex=lane.index;line=lane.tile;screenMine=lane.mine;
        }
      }
      if(line) {
        const midpoint=previousPlan?.posture==='meet' && previousPlan.meeting?.mine===id(screenMine)?
          previousPlan.meeting:{x:(lead.x+line.x)/2,y:(lead.y+line.y)/2};
        meeting=reachableFrom(byID[lead.id],midpoint.x,midpoint.y);
        if(!meeting || dist(meeting,midpoint)>3) meeting=null;
        else meeting={x:meeting.x,y:meeting.y,mine:id(screenMine)};
        for(const bow of bows) {
          const mine=pos(screenMine);
          const cover=miners.map(w=>workSites[w.id] || w).filter(w=>dist(w,mine)<8)
            .sort((a,b)=>dist(a,bow)-dist(b,bow))[0];
          let retreat=line;
          if(cover) {
            const foe=ground.reduce((a,b)=>dist(a,cover)<dist(b,cover)?a:b);
            const length=Math.max(0.1,dist(foe,cover));
            retreat={x:cover.x+2*(cover.x-foe.x)/length,y:cover.y+2*(cover.y-foe.y)/length};
          }
          for(const [destination,points] of [[retreat,fallbackPoints],[meeting,meetingPoints]]) {
            if(!destination) continue;
            const tile=reachableFrom(byID[bow.id],destination.x,destination.y);
            if(tile && dist(tile,destination)<=2) points.set(bow.id,tile);
            else if(points===fallbackPoints) {
              const fallback=reachableFrom(byID[bow.id],line.x,line.y);
              if(fallback && dist(fallback,line)<=2) points.set(bow.id,fallback);
            }
          }
        }
        if(meeting && meetingPoints.size) {
          const reachableWorkers=workers.filter(w=>canHelp(id(w)) && !usedWorkers[id(w)] && id(w)!==S.scoutId &&
            (S.jobMines[id(w)]===id(screenMine) || dist(pos(w),pos(screenMine))<8) &&
            !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') &&
            !groups.some(other=>other!==g && other.workers.some(a=>a.id===id(w))))
            .map(w=>ownSnapshots[id(w)]).filter(a=>scope.isReachable(Math.ceil(a.x),Math.ceil(a.y),meeting.x,meeting.y))
            .map(a=>({a,bound:walkLowerBound(a,meeting)}))
            .sort((a,b)=>a.bound-b.bound || a.a.id-b.a.id);
          const nearest=[];
          for(const {a,bound} of reachableWorkers) {
            if(nearest.length===4 && bound>nearest[3].walk) break;
            if(a.speed>0 && bound>a.speed*config.horizonTicks/20) continue;
            const walk=walkFrom(a,meeting);
            if(!(walk>=0 && walk/a.speed<=config.horizonTicks/20)) continue;
            nearest.push({a,walk});
            nearest.sort((a,b)=>a.walk-b.walk || a.a.id-b.a.id);
            if(nearest.length>4) nearest.pop();
          }
          helpers=nearest.map(v=>v.a);
        }
        if(helpers.some(a=>!miners.includes(a))) mining=forecast(required);
      }
    }
    let evading=0;
    const reliefAtNatural=a=>{
      const site=buildersAtSite.get(a.id);
      if(!site || site.getTypeName()!=='Castle')return false;
      if(contact.every(e=>e.type==='Wolf') || id(site)===S.naturalCrew?.castle)
        return !contact.some(e=>e.targetId===a.id && (e.type!=='Wolf' || wolfNearBuilder(e,a)));
      return false;
    };
    const wolfOnly=contact.every(e=>e.type==='Wolf');
    const available=a=>(!wolfOnly || canHelp(a.id)) && !usedWorkers[a.id] && !reliefAtNatural(a) && (buildersAtSite.has(a.id) ||
      !/^Build |^Repair$/.test(byID[a.id].getCurrentOrderName()||''));
    const eligible=miners.filter(available);
    const prior=new Set(previousPlan?.fighters || []);
    const crewChanges=fighters=>fighters.filter(w=>!prior.has(w)).length+
      [...prior].filter(w=>!fighters.includes(w)).length;
    // Value a lost miner's replacement time separately from its combat damage.
    const score=(fight,fighters,escapes)=>fight.losses[0]-fight.losses[1]+
      50*fight.deadWorkers.length+fight.guardLoss+200*Number(fight.lostBuilding)+20*fight.alive[1]+
      fight.workerSeconds*0.8+(castleScreen?fight.archerDamage*3:0)+escapes.size*3+crewChanges(fighters)*2;
    let plan={fighters:[],escapes:new Map(),fight:mining,posture:'engage'};
    let best=score(mining,[],plan.escapes);
    let nextRank=0, bestRank=-1;
    const alternatives={engage:best};
    // When a comparable standing army is available, pay for a pull with prevented losses.
    const ownStrength=candidates.reduce((sum,u)=>sum+P.power(u),0);
    const raidStrength=opponents.reduce((sum,u)=>sum+P.power(u),0);
    const established=bases.filter(b=>b.finished && b.mine && workers.some(w=>S.jobs[id(w)]===b.id)).length>=3;
    const wolfProbe=contact.every(e=>e.type==="Wolf") && !contact.some(e=>{const target=ownSnapshots[e.targetId];return target && P.edge(target,e)<=e.range+1.5;});
    const fundedDefense=(established || wolfProbe) && ownStrength>=raidStrength && candidates.some(u=>u.type==='Archer');
    if(fundedDefense)result.miningLines.push(g.point);
    const guardInvestment=candidates.slice(0,required).reduce((sum,a)=>sum+a.cost,0);
    const beaten=mining.guardLoss*2>=guardInvestment && mining.losses[0]>mining.losses[1];
    const pullRuledOut=!mining.deadWorkers.length && !mining.lostBuilding &&
      ((wolfProbe && !mining.guardLoss) || (fundedDefense && !beaten));
    function consider(fighters,escapes,posture='engage',rank=nextRank++) {
      if(fighters.length && pullRuledOut)return;
      function paysForPull(fight) {
        if(!fundedDefense || !fighters.length)return true;
        const saved=50*(mining.deadWorkers.length-fight.deadWorkers.length)+mining.guardLoss-fight.guardLoss+
          200*(Number(mining.lostBuilding)-Number(fight.lostBuilding));
        return saved>.8*Math.max(0,fight.workerSeconds-mining.workerSeconds);
      }
      const competitive=fight=>{
        if(!paysForPull(fight)) return false;
        const cost=score(fight,fighters,escapes);
        return alternatives[posture]===undefined || cost<alternatives[posture] ||
          cost<best || (cost===best && rank<bestRank);
      };
      const fight=forecast(required,fighters,escapes,posture,competitive);
      if(!fight || !paysForPull(fight))return;
      const cost=score(fight,fighters,escapes);
      if(alternatives[posture]===undefined || cost<alternatives[posture]) alternatives[posture]=cost;
      if((cost<best || (cost===best && rank<bestRank)) && (!cleared(mining) || ((!fighters.length || castle && !castle.finished && opponents.every(e=>e.range<=1)) && castleScreen && mining.archerDamage>0))){best=cost;bestRank=rank;plan={fighters,escapes,fight,posture};}
    }
    if(fallbackPoints.size) {
      consider([],new Map(),'kite');
      consider([],new Map(),'regroup');
    }
    for(let n=1;n<=helpers.length;n++) consider(helpers.slice(0,n).map(a=>a.id),new Map(),'meet');
    if(!cleared(mining) && eligible.length) {
      const none=new Map(),ids=eligible.map(a=>a.id);
      if(ground.length) {
        // Exhaust small fights; sample larger pulls at fixed intervals.
        const stride=ids.length<=8?1:3;
        const counts=[];
        for(let n=1;n<ids.length;n+=stride) counts.push(n);
        counts.push(ids.length);
        for(const posture of fallbackPoints.size?['engage','kite','regroup']:['engage']) {
          const firstRank=nextRank;
          nextRank+=counts.length;
          // An early strong incumbent tightens the bounds on the other pulls.
          // Keep the original increasing-count rank for exact score ties.
          const previousCount=previousPlan?.posture===posture ? previousPlan.fighters?.length : 0;
          const order=new Set([previousCount,ids.length,...counts]);
          for(const n of order) {
            const index=counts.indexOf(n);
            if(index>=0) consider(ids.slice(0,n),none,posture,firstRank+index);
          }
        }
      }
      const routes=new Map();
      for(const a of eligible){
        const route=workerEscapeRoute(byID[a.id],contact);
        if(route) routes.set(a.id,route);
      }
      if(!ground.length){
        for(const id of mining.deadWorkers) if(routes.has(id)) plan.escapes.set(id,routes.get(id));
      } else {
        const fighting=plan.fighters;
        const exposed=eligible.find(a=>plan.fight.deadWorkers.includes(a.id) && routes.has(a.id));
        if(exposed) consider(fighting.filter(i=>i!==exposed.id),new Map([[exposed.id,routes.get(exposed.id)]]),plan.posture);
        if(routes.size && miners.length===g.workers.length) consider([],routes);
      }
    }
    for(const a of bows) if(fallbackPoints.has(a.id)){
      const choice=castleScreen && !pursued.has(a.id)?'engage':plan.posture;
      S.guardForecasts[a.id]={choice,point:choice==='meet'?meetingPoints.get(a.id):choice==='engage'?null:fallbackPoints.get(a.id)};
    }
    let mode='mine';
    if(plan.fighters.length) mode='assist';
    else if(plan.escapes.size) mode=ground.length && plan.escapes.size===g.workers.length?'withdraw':'evade';
    for(const a of eligible) {
      if(buildersAtSite.has(a.id) && (plan.fighters.includes(a.id) || plan.escapes.has(a.id))) {
        replaceBuilder(buildersAtSite.get(a.id),a.id);
      }
    }
    for(const a of g.workers.concat(helpers.filter(a=>!g.workers.includes(a) && plan.fighters.includes(a.id)))) {
      const w=byID[a.id];
      managedWorkers.add(a.id);
      if(!available(a)) continue;
      if(contact.every(e=>e.type==="Wolf") && contactMine(w))continue;
      if(plan.fighters.includes(a.id)) {
        const foe=P.target(a,ground,observations);
        if(foe){
          workSites[a.id] ||= pos(w);
          if(plan.posture==='meet' && dist(a,meeting)>1) {
            move(w,meeting);
            usedWorkers[a.id]=true;
            continue;
          }
          result.assisting.add(a.id);
          order('Attack',[w],{unit:enemyById.get(foe.id)},2);
          usedWorkers[a.id]=true;
          continue;
        }
      }
      const route=plan.escapes.get(a.id);
      if(route){
        if(route.mine){
          order('Mine',[w],{unit:route.mine},2);
          const base=safeBases.find(b=>b.mine && id(b.mine)===id(route.mine));
          if(base) {S.jobs[a.id]=base.id;S.jobMines[a.id]=id(route.mine);}
          else delete S.jobMines[a.id];
        } else order('Move',[w],route.point,2);
        usedWorkers[a.id]=true;S.evacuatingWorkers[a.id]=now;evading++;
      }
    }
    if(cleared(mining)) for(const foe of contact)result.coveredContacts.add(foe.id);
    if(cleared(mining) && inRange>=required)for(const foe of contact)result.confirmedContacts.add(foe.id);
    S.stats.predictionCalls+=calls;
    S.assetDefence[Math.min(...contact.map(e=>e.id))]={required,sufficient:cleared(mining),calls,guards:progress.map(p=>p.id),
      inRange,engaging,progress,mode,evading,alternatives,meeting,meetingCandidates:helpers.length,posture:plan.posture,fighters:plan.fighters,workers:g.workers.map(a=>a.id),miningDeaths:mining.deadWorkers,assistDeaths:plan.fight.deadWorkers};
  }
  return result;
}

function escapeMine(w,threats) {
  const a=ownSnapshots[id(w)];
  const clearance=p=>Math.min(...threats.map(e=>dist(p,e)-e.range));
  const options=mines.filter(m=>mineAvailable(m)).map(m=>{
    const p=pos(m),length=Math.max(1,dist(a,p));
    const step={x:a.x+(p.x-a.x)*Math.min(1,3/length),y:a.y+(p.y-a.y)*Math.min(1,3/length)};
    return {m,p,length,gain:clearance(step)-clearance(a)};
  }).filter(o=>o.length>3 && o.gain>0.1 && clearance(o.p)>clearance(a)+2)
    .sort((l,r)=>Number(!safeBases.some(b=>b.mine && id(b.mine)===id(l.m)))-Number(!safeBases.some(b=>b.mine && id(b.mine)===id(r.m))) ||
      l.length-r.length || id(l.m)-id(r.m));
  for(const o of options){
    const p=reachableFrom(w,o.p.x,o.p.y);
    if(!p || dist(p,o.p)>4) continue;
    return o.m;
  }
  return null;
}

function workerEscapeRoute(w,threats) {
  const a=ownSnapshots[id(w)],mine=escapeMine(w,threats);
  if(mine) return {point:pos(mine),mine};
  const clearance=p=>Math.min(...threats.map(e=>dist(p,e)-e.range));
  const points=[[1,0],[-1,0],[0,1],[0,-1],[0.7,0.7],[-0.7,0.7],[0.7,-0.7],[-0.7,-0.7]]
    .map(([x,y])=>reachableFrom(w,a.x+10*x,a.y+10*y)).filter(p=>p && clearance(p)>clearance(a)+1)
    .sort((l,r)=>clearance(r)-clearance(l)||l.x-r.x||l.y-r.y);
  return points.length?{point:points[0]}:null;
}

// Shared by Mech and the Archer opening. Expansion surveys keep their own scout.
// Only live sightings count. Remembered enemies must not reset the clock.
function scoutQuietFront(hold=false){
  const intel=S.armyIntel ||= {lastContact:now,next:now,missions:0};
  const contacts=visible.filter(e=>!e.building && e.type!=='Worker' && e.damage>0);
  if(contacts.length){
    intel.lastContact=now;
    intel.composition={};
    for(const e of contacts)intel.composition[e.type]=(intel.composition[e.type]||0)+1;
  }
  const defending=!attacking && !S.launched && !emergency && !raided;
  let unit=byID[intel.id];
  if(intel.id!=null && (!unit || assetGuards.has(intel.id) || forwardMembers.has(intel.id) ||
      S.wallSeats[intel.id] || intel.id===S.scoutId || committed[intel.id])){
    delete intel.id;intel.next=now+20;return;
  }
  if(!unit){
    if(hold || S.scoutId!=null || !defending || now-intel.lastContact<20 || now<intel.next || S.returningScout ||
       !enemyStarts.length || S.squads.main?.state==='retreat')return;
    const available=army.filter(u=>u.getTypeName()==='Archer' && id(u)!==S.scoutId &&
      !assetGuards.has(id(u)) && !forwardMembers.has(id(u)) && !S.wallSeats[id(u)] &&
      !mainRaiderGuards.has(id(u)) && !committed[id(u)] && !S.guardTargets?.[id(u)] &&
      (!S.assignment[id(u)] || ['main','reserve'].includes(S.assignment[id(u)])));
    if(available.length<4)return;
    const target=enemyStarts[intel.missions%enemyStarts.length];
    unit=available.filter(u=>u.getCurrentHP()>=u.getEffectiveValue('hp')*.9)
      .sort((a,b)=>dist(pos(a),target)-dist(pos(b),target)||id(a)-id(b))[0];
    if(!unit)return;
    intel.id=id(unit);intel.departed=now;intel.target=target;intel.missions++;
    intel.returning=false;delete S.orders[intel.id];
  }
  const p=pos(unit);
  if(!intel.returning && (!defending || contacts.length || now-intel.departed>=55 ||
      dist(p,intel.target)<6 || unit.getCurrentHP()<unit.getEffectiveValue('hp')*.9 ||
      visible.some(e=>e.building && (e.type==='Dragons Lair' || e.damage>0) && dist(p,e)<12))){
    intel.returning=true;intel.turn=now;intel.next=now+20;
  }
  const anchor=bases.filter(b=>b.finished).sort((a,b)=>dist(a,p)-dist(b,p)||a.id-b.id)[0]||home;
  if(intel.returning && (dist(p,anchor)<8 || now-intel.turn>55)){
    delete intel.id;return;
  }
  const dest=intel.returning?anchor:intel.target;
  if(intel.departed===now || intel.turn===now || unit.getCurrentOrderName()!=='Move'){
    const q=reachableFrom(unit,dest.x,dest.y);
    if(q)scope.order('Move',[unit],q);
  }
}

// Four-connected traversal has the same reachability as the engine's grid:
// a diagonal step requires both adjacent orthogonal cells to be open.
function checkOpeningWall(mine,worker) {
  const origin=mine.getBuildPosition(), width=scope.getMapWidth(), height=scope.getMapHeight();
  if(width*height>150000) return null;
  const stride=width+2, index=(x,y)=>y*stride+x;
  const grid=new Uint8Array(stride*(height+2)), visits=new Int32Array(grid.length);
  const queue=new Int32Array(grid.length), directions=[1,-1,stride,-stride];
  const parent=new Int32Array(grid.length); let stamp=0;
  for(let y=1;y<=height;y++) for(let x=1;x<=width;x++) grid[index(x,y)]=scope.positionIsPathable(x,y);
  const open=(i,wide)=>grid[i] && (!wide || (grid[i+1] && grid[i+stride] && grid[i+stride+1]));
  function nearest(x,y,accept) {
    let best=0,score=Infinity;
    for(let i=0;i<grid.length;i++) if(accept(i)){
      const d=(i%stride-x)**2+(Math.floor(i/stride)-y)**2;
      if(d<score){best=i;score=d;}
    }
    return best;
  }
  function flood(from,wide,target) {
    stamp++;
    if(!from || !open(from,wide))return false;
    let end=1; queue[0]=from; visits[from]=stamp;
    for(let j=0;j<end;j++) {
      if(queue[j]===target)return true;
      for(const step of directions){
        const next=queue[j]+step;
        if(visits[next]!==stamp && open(next,wide)){queue[end++]=next;visits[next]=stamp;parent[next]=queue[j];}
      }
    }
    return false;
  }
  const main=nearest(home.x,home.y,i=>open(i,true));
  flood(main,true,0);
  const field=nearest(width/2,height/2,i=>visits[i]===stamp && open(i,true));
  if(!field || !main || field===main)return null;
  const approaches=enemyStarts.map(p=>nearest(p.x,p.y,i=>grid[i]));
  if(!approaches.length)return null;
  const enemyExits=enemyStarts.map(p=>nearest(p.x,p.y,i=>open(i,true)));
  const sizes=['house','barracks','castle'].map(type=>scope.getTypeFieldValue(type,'size'));
  const cache=new Map(), mineX=origin.x+1,mineY=origin.y+1;
  const mineLevel=scope.getHeightLevel(mineX,mineY);
  function pad(x,y,type,size){
    const key=type+','+x+','+y;
    if(cache.has(key))return cache.get(key);
    let result=null;
    if(x>=2 && y>=2 && x+size<=width && y+size<=height && scope.canBuildAt(x,y,type)){
      const cells=[];
      for(let dx=0;dx<size;dx++)for(let dy=0;dy<size;dy++)cells.push(index(x+dx,y+dy));
      if(cells.every(i=>grid[i]))result={x,y,size,cells};
    }
    cache.set(key,result);return result;
  }
  function touching(b,type,size){
    const pads=[];
    function add(x,y){const p=pad(x,y,type,size);if(p)pads.push(p);}
    for(let d=1-size;d<b.size;d++){
      add(b.x+d,b.y-size);add(b.x+d,b.y+b.size);
      add(b.x-size,b.y+d);add(b.x+b.size,b.y+d);
    }
    return pads;
  }
  const bounds=Math.ceil(scope.getMineDistance()+4+sizes[2]);
  const castles=[];
  for(let x=mineX-bounds;x<=mineX+bounds;x++)for(let y=mineY-bounds;y<=mineY+bounds;y++){
    const cx=x+(sizes[2]-1)/2,cy=y+(sizes[2]-1)/2;
    const gap=Math.hypot(cx-mineX,cy-mineY);
    if(gap>scope.getMineDistance()+4 || scope.getHeightLevel(cx,cy)!==mineLevel)continue;
    const c=pad(x,y,'castle',sizes[2]);if(c)castles.push({...c,gap,cx,cy});
  }
  castles.sort((a,b)=>a.gap-b.gap || dist(a,home)-dist(b,home));
  // Test full walls first. In the second pass the only extra opening allowed
  // is on the mine side of the wall, at any distance from the mine.
  for(const kind of ['full','one-side']){
   let best=null,bestCost=-1,bestGap=Infinity;
   for(const c of castles){
    // Castle sites are ordered by mining distance. Rank walls at the closest viable distance.
    if(c.gap>bestGap)break;
    const lane=[],vx=mineX-c.cx,vy=mineY-c.cy;
    for(let x=Math.max(1,Math.min(c.x,mineX)-2);x<=Math.min(width,Math.max(c.x+c.size,mineX)+2);x++)
      for(let y=Math.max(1,Math.min(c.y,mineY)-2);y<=Math.min(height,Math.max(c.y+c.size,mineY)+2);y++){
        const t=((x-c.cx)*vx+(y-c.cy)*vy)/(c.gap*c.gap),i=index(x,y);
        if(grid[i]&&t>0&&t<1&&Math.hypot(x-c.cx-t*vx,y-c.cy-t*vy)<=1.5)lane.push(i);
      }
    // Reserve all open ground across the facing edges, including the existing
    // three-tile mining lane. A legal building footprint can still block mining.
    const back=[];
    if(kind==='one-side'){
      // Temporarily close only the mine-facing exit to the map edge. A Wolf
      // reaching the main even then can still enter around the building side.
      const scale=Math.max(Math.abs(vx),Math.abs(vy));
      for(let step=1;;step++){
        const x=Math.round(mineX+step*vx/scale),y=Math.round(mineY+step*vy/scale);
        if(x<1||x>width||y<1||y>height)break;
        const i=index(x,y);if(grid[i])back.push(i);
      }
    }    const haul=new Set(lane);
    const right=c.x+c.size-1,bottom=c.y+c.size-1;
    const mx0=origin.x,my0=origin.y,mx1=mx0+2,my1=my0+2;
    function reserve(x0,x1,y0,y1){
      for(let x=x0;x<=x1;x++)for(let y=y0;y<=y1;y++)haul.add(index(x,y));
    }
    if(right<mx0 || mx1<c.x)
      reserve(Math.min(right,mx1)+1,Math.max(c.x,mx0)-1,Math.max(c.y,my0),Math.min(bottom,my1));
    if(bottom<my0 || my1<c.y)
      reserve(Math.max(c.x,mx0),Math.min(right,mx1),Math.min(bottom,my1)+1,Math.max(c.y,my0)-1);
    // Generate all legal adjoining pads on the original terrain, before masking.
    const pairs=touching(c,'barracks',sizes[1]).map(b=>({b,houses:touching(b,'house',sizes[0]).filter(h=>
      h.x+h.size<=c.x||h.y+h.size<=c.y||c.x+c.size<=h.x||c.y+c.size<=h.y)}));
    for(const {b,houses} of pairs){
      if(b.cells.some(i=>haul.has(i)))continue;
      const blocked=new Set([...c.cells,...b.cells,...lane,...back]);
      for(const i of blocked)grid[i]=0;
      // Any House that misses an existing bypass leaves that exact path open.
      const bypass=new Set();
      if(flood(main,false,field))for(let i=field;i!==main;i=parent[i])bypass.add(i);
      for(const h of houses){
        if(h.cells.some(i=>haul.has(i)))continue;
        if(bypass.size&&!h.cells.some(i=>bypass.has(i)))continue;
        for(const i of h.cells)grid[i]=0;
        const leaks=flood(main,false,field)||approaches.some(i=>visits[i]===stamp);
        const pockets=[];
        if(!leaks)for(let dx=-1;dx<=b.size;dx++)for(let dy=-1;dy<=b.size;dy++){
          const i=index(b.x+dx,b.y+dy);if(grid[i]&&visits[i]===stamp)pockets.push(i);
        }
        if(pockets.length>=2){
          // Save firing tiles from the home flood while the crossing is closed.
          const cover=[];
          const builderSeats=[];
          for(let x=c.x-1;x<=c.x+c.size;x++)for(let y=c.y-1;y<=c.y+c.size;y++){
            const i=index(x,y);
            if(grid[i] && visits[i]===stamp && !haul.has(i))builderSeats.push({x:x-.5,y:y-.5});
          }
          const crossing={x:(c.cx+mineX)/2-.5,y:(c.cy+mineY)/2-.5};
          for(let x=Math.floor(crossing.x)-6;x<=crossing.x+7;x++)for(let y=Math.floor(crossing.y)-6;y<=crossing.y+7;y++){
            const cell=index(x,y),p={x:x-.5,y:y-.5};
            if(visits[cell]===stamp && grid[cell] && !haul.has(cell) && dist(p,crossing)<=5.3)
              cover.push(p);
          }
          const barracksX=b.x+.5,barracksY=b.y+.5;
          cover.sort((a,b)=>Math.abs(dist(a,crossing)-3.8)-Math.abs(dist(b,crossing)-3.8) ||
            dist(a,{x:barracksX,y:barracksY})-dist(b,{x:barracksX,y:barracksY}) || a.x-b.x || a.y-b.y);
          const unmask=cells=>{
            for(const i of cells)if(!c.cells.includes(i)&&!b.cells.includes(i)&&!h.cells.includes(i))grid[i]=1;
          };
          unmask(back);
          for(const i of lane)if(!c.cells.includes(i)&&!b.cells.includes(i)&&!h.cells.includes(i))grid[i]=1;
          flood(main,true,0);
          // A complete 2x2 footprint must fit inside the worker crossing and
          // share the connected wide route from our main to the enemy approach.
          const wide=visits[field]===stamp && enemyExits.every(i=>visits[i]===stamp) &&
            lane.some(i=>visits[i]===stamp && [i,i+1,i+stride,i+stride+1].every(j=>haul.has(j)&&grid[j]));
          flood(main,false,0);
          const open=approaches.every(i=>visits[i]===stamp);
          // Among legal walls prefer the longest Wolf route from the nearest enemy approach.
          let cost=Infinity;
          if(wide&&open)for(const enemy of approaches){
            let steps=0;
            for(let i=enemy;i!==main;i=parent[i])steps++;
            cost=Math.min(cost,steps);
          }
          for(const i of back)grid[i]=0;
          for(const i of lane)grid[i]=0;
          if(wide&&open&&cost>bestCost){
            const edge=reachableFrom(worker,h.x-1,h.y-1);
            if(edge&&dist(edge,h)<=4){
              const xy=p=>({x:p.x,y:p.y}),i=pockets[0];
              bestGap=c.gap;
              bestCost=cost;
              best={kind,cost,cover,builderSeats,House:xy(h),Barracks:xy(b),Castle:xy(c),pocket:{x:i%stride-.5,y:Math.floor(i/stride)-.5}};
            }
          }
        }
        for(const i of h.cells)if(!blocked.has(i))grid[i]=1;
      }
      for(const i of blocked)grid[i]=1;
    }
   }
   if(best)return best;
  }
  return null;
}

// Even without a wall, give the builder a concrete footprint to reveal.
function openingCastleSpot(mine,worker,skip,barracks) {
  const p=pos(mine),size=scope.getTypeFieldValue('castle','size'),level=scope.getHeightLevel(p.x,p.y);
  const barracksSize=scope.getTypeFieldValue('barracks','size');
  let best=null,score=Infinity,connected=false;
  const radius=Math.ceil(scope.getMineDistance())+7;
  for(let x=Math.max(2,Math.floor(p.x)-radius);x<=Math.min(scope.getMapWidth()-size,Math.ceil(p.x)+radius);x++){
    for(let y=Math.max(2,Math.floor(p.y)-radius);y<=Math.min(scope.getMapHeight()-size,Math.ceil(p.y)+radius);y++){
      const center={x:x-1+size/2,y:y-1+size/2},d=dist(center,p);
      const touches=barracks && d<=scope.getMineDistance()+4 && (
        ((x+size===barracks.x || barracks.x+barracksSize===x) && y<barracks.y+barracksSize && barracks.y<y+size) ||
        ((y+size===barracks.y || barracks.y+barracksSize===y) && x<barracks.x+barracksSize && barracks.x<x+size));
      const rank=d+.04*dist(center,home);
      if((connected && !touches) || (!!touches===connected && rank>=score) ||
         skip?.has(x+','+y) || scope.getHeightLevel(center.x,center.y)!==level ||
         !scope.canBuildAt(x,y,'castle') || crowdsRamp(x,y,size))continue;
      const edge=reachableFrom(worker,x-1,y-1),mineEdge=reachableFrom(worker,p.x,p.y);
      if(!edge||dist(edge,{x,y})>4||!mineEdge||dist(mineEdge,p)>4)continue;
      const walk=scope.getGroundDistance(edge.x,edge.y,mineEdge.x,mineEdge.y);
      if(walk<=0||walk>18)continue;
      best={x,y};score=rank;connected=!!touches;
    }
  }
  return best;
}

function planNaturalOpening() {
  const worker=workers.find(onWalkableField);
  if(!worker)return;
  const choices=expansionMines.filter(m=>dist(pos(m),home)>=14 && enemyStarts.every(e=>dist(e,pos(m))>dist(home,pos(m))));
  const costs=mineRouteCosts(worker,choices.map(pos));
  const route=m=>costs[m.getX()+','+m.getY()]??Infinity;
  const mine=choices.filter(m=>Number.isFinite(route(m))).sort((a,b)=>route(a)-route(b)||id(a)-id(b))[0];
  if(!mine)return null;
  const wall=checkOpeningWall(mine,worker);
  return {mine:id(mine),wall,castle:wall?.Castle || openingCastleSpot(mine,worker),completed:{},skipped:new Set()};
}

function abandonOpeningSite(plan,type) {
  if(type==='Castle' && plan.castle)plan.skipped.add(plan.castle.x+','+plan.castle.y);
  if(type==='Castle' && plan.wall) plan.fallbackWall=plan.wall;
  plan.wall=null;
  delete plan.survey;
  const mine=mines.find(m=>id(m)===plan.mine),worker=workers.find(onWalkableField);
  plan.castle=mine && worker ? openingCastleSpot(mine,worker,plan.skipped,plan.fallbackWall?.Barracks) : null;
}

// The House and Barracks can still shelter Archers after the Castle shifts.
// Keep only home-side firing tiles that serve the actual mine crossing.
function offsetCastlePocket(plan,wall,castle){
  const mine=mines.find(m=>id(m)===plan.mine);
  if(!mine || !['House','Barracks'].every(type=>typed(type).some(b=>{
    const p=b.getBuildPosition();
    return p.x===wall[type].x && p.y===wall[type].y;
  })))return null;
  const center=pos(castle),gold=pos(mine),dx=gold.x-center.x,dy=gold.y-center.y;
  const crossing={x:center.x+dx/2,y:center.y+dy/2};
  const main=byID[S.startingCastleId],pad=main?.getBuildPosition();
  if(!pad)return null;
  const size=main.getFieldValue('size'),exits=[];
  for(let i=0;i<size;i++)
    exits.push([pad.x-1,pad.y+i],[pad.x+size,pad.y+i],[pad.x+i,pad.y-1],[pad.x+i,pad.y+size]);
  const cover=wall.cover.filter(q=>{
    const x=Math.ceil(q.x),y=Math.ceil(q.y);
    const t=Math.max(0,Math.min(1,((q.x-center.x)*dx+(q.y-center.y)*dy)/(dx*dx+dy*dy||1)));
    return dist(q,crossing)<=5.3 && Math.hypot(q.x-center.x-t*dx,q.y-center.y-t*dy)>1.5 &&
      scope.positionIsPathable(x,y) && exits.some(([sx,sy])=>scope.isReachable(sx,sy,x,y));
  });
  if(!cover.length)return null;
  const pocket=cover.reduce((best,q)=>dist(q,wall.pocket)<dist(best,wall.pocket)?q:best);
  return {kind:'offset',House:wall.House,Barracks:wall.Barracks,Castle:castle.getBuildPosition(),cover,pocket};
}

// Each rule is read when its consumer runs. Missions precede phase advancement.
function regularOpening() {
  return {
    postOpening() { return S.phase>=4 || done('Castle').length>=3; },
    fourthMineReady() {
      // Enough siege to cover the front and the expansion, or established economic tech.
      const covered=S.filledThreeBases &&
        army.filter(u=>u.getTypeName()==='Catapult').length>=2*C.attackMinCatapults;
      return covered || done('Castle').length>=4 ||
        (S.economicTech && started('Forge','Damage') && started('Armory','Archer Range'));
    },
    firstNatural() { return !S.proxyOpening && S.phase<=1 && typed('Barracks').length<=1 && !S.retakeNatural && !(C.emergencySecondBarracks && S.rushDefenseUntil>now); },
    preparingSiege() {
      return S.phase===3 && typed('Castle').length===2 && done('Workshop').length>0 &&
        !army.some(u=>u.getTypeName()==='Catapult') &&
        !done('Workshop').some(b=>b.getUnitTypeNameInProductionQueAt(1)==='Catapult');
    },
    allowEarlyWorkshop: true,
    phaseComplete() {
      switch(S.phase) {
        case 0: return done('Barracks').length>=1;
        case 1: return done('Castle').length>=2;
        case 2: return done('Workshop').length>=1&&done('Barracks').length>=2;
        case 3: return done('Castle').length>=3;
      }
    },
    buildingTargets() {
      return {
        Castle: postOpening ? Math.max(3,bases.length+Number(startMiningBase)) : S.phase>=3 ? 3 : S.phase>=1 ? 2 : 1,
        Barracks: S.phase>=4 ? C.threeBaseBarracks : S.phase>=2 ? 2 : 1,
        Workshop: Number(S.phase>=2)
      };
    },
    prepareExpansion() {
      const natural=bases.length===1 && S.phase===1 && workers.length>=10 && (S.proxyOpening ? army.length>=8 : budget>=cost('Castle')/2);
      const third=bases.length===2 && S.phase===3 && workers.length>=C.expansionMinWorkers[2] &&
        army.length>=C.archersPerCatapult && army.some(u=>u.getTypeName()==='Catapult');
      const fourth=bases.length===3 && startMiningBase;
      return natural || third || fourth;
    },
    naturalReady(workerCount,archers,savingForFirstNatural) {
      return S.phase===1 && typed('Castle').length===1 && done('Barracks').length && workerCount>=(savingForFirstNatural?10:C.workersPerMine) && (!S.proxyOpening || archers>=8);
    },
    thirdReady(archers,cats) {
      return S.phase===3 && bases.length===2 && workers.length>=C.expansionMinWorkers[2] &&
        now>=C.expansionMinSeconds[2] && archers>=C.archersPerCatapult && cats>=1;
    },
    constructionBlock(workerCount,archers,savingForFirstNatural,preparingThird) {
      const n=typed('Castle').length;
      if(savingForFirstNatural && workerCount<10) return 'preparing ten Workers';
      if(preparingThird) return 'first Catapult before third base';
      if (workers.length<C.expansionMinWorkers[Math.min(n,3)] || now<C.expansionMinSeconds[Math.min(n,3)]) return 'expansion worker/time readiness';
      // First Barracks must finish before base two; Workshop/rax two before base three.
      if ((n===1&&!done('Barracks').length)||(n===2&&(!done('Workshop').length||done('Barracks').length<2))) return blocking || 'waiting for expansion production buildings';
      return false;
    }
  };
}

// The opening owns timing and targets. Mining, escort, placement, recovery and
// the command budget all continue to run in the normal update.
function twoBarracksArchers() {
  const progress=S.archerOpening;
  if(progress.trained.length<10) {
    for(const u of army) {
      if(u.getTypeName()==='Archer' && u.getOrigin()==='trained' && !progress.trained.includes(id(u)))
        progress.trained.push(id(u));
      if(progress.trained.length===10) break;
    }
  }
  const covered=()=>own.some(u=>u.getTypeId()==='catapult') &&
    own.filter(u=>u.getTypeId()==='gatlinggun').length>=2;
  const naturalReady=()=>bases.length===1 && (progress.trained.length>=6 || covered());
  const thirdReady=()=>bases.length===2 && bases.every(b=>b.finished) && (workers.length>=C.workersPerMine*bases.length || (workers.length>=14 && covered() && bases.every(b=>!b.threats.some(e=>e.damage>0 && dist(e,b)<11))));
  return {
    postOpening: ()=>false,
    fourthMineReady: ()=>false,
    firstNatural: ()=>false,
    preparingSiege: ()=>false,
    allowEarlyWorkshop: false,
    phaseNames: ['two Barracks','ten Archers and second base','20 Workers and third base','Workshop'],
    phaseComplete() {
      switch(S.phase) {
        case 0: return done('Barracks').length>=2;
        case 1: return done('Castle').length>=2;
        case 2: return done('Castle').length>=3;
        case 3: return done('Castle').length>=3 && done('Barracks').length>=2 && done('Workshop').length>=1;
      }
    },
    buildingTargets() {
      return {Castle:S.phase>=2 ? 3 : S.phase>=1 ? 2 : 1, Barracks:2, Workshop:Number(S.phase>=3)};
    },
    prepareExpansion() {
      return S.phase>=1 && (naturalReady() || thirdReady()) && (!S.proxyOpening || army.length>=8);
    },
    naturalReady, thirdReady,
    constructionBlock() {
      if(bases.length===1 && !naturalReady()) return 'waiting for ten trained Archers';
      if(bases.length===2 && !thirdReady()) return 'waiting for two bases and 20 Workers';
      return false;
    },
    pressureTarget() {
      return undefined;
    }
  };
}

function canSurveyThird(){
  const fundedSurvey=bases.length===2 && bases.every(b=>b.finished) &&
    (workers.length>=C.workersPerMine*2 || (workers.length>=14 && budget>=cost('Castle')*.7 &&
      !bases.some(b=>b.threats.some(e=>e.damage>0 && now-e.seen<12 && dist(e,b)<17)))) &&
    S.debug?.blocking==='no visible safe reachable site / builder for Castle';
  return fundedSurvey;
}

if (!scope.seven) {
  scope.seven = {
    chatDebug:scope.venibotSelection?.debug, config: SEVEN_CONFIG, model: createSevenPredictor(), phase: 0, phaseHistory: [],
    memory: {}, pending: {}, investments: {}, jobs: {}, jobMines:scope.venibotSelection?.mines || {}, repairs: {}, orders: {}, squads: {},
    assignment: {}, raids: {}, nextScout: SEVEN_CONFIG.scoutStart, scoutIndex: 0, lastDebug: -99,
    spotTry: 0, maxed: false, launched: false, predictions: {}, nextPrediction: {},
    stats: {lostBuildings: 0, failedBuilds: 0, recoveredBuilds: 0, predictionCalls: 0}
  };
}
var S = scope.seven, C = S.config, P = S.model;
var now = scope.getCurrentGameTimeInSec(), me = scope.getMyPlayerNumber();
var id = u => u.getUnitID();
var byId = (a,b) => id(a)-id(b);
var pos = u => ({x: u.getX(), y: u.getY()});
// Field(px,py,true) uses ceil. The Scope grid APIs truncate their arguments.
function reachableFrom(u,x,y) {
  return scope.getClosestReachableField(Math.ceil(u.getX()),Math.ceil(u.getY()),x,y);
}
function mineSurveyTile(scout,point,mine) {
  const height=scope.getHeightLevel(mine.x,mine.y);
  const fromX=Math.ceil(scout.getX()),fromY=Math.ceil(scout.getY());
  const x=Math.round(point.x),y=Math.round(point.y);
  let best=null,bestDistance=Infinity;
  for(let dx=-4;dx<=4;dx++) for(let dy=-4;dy<=4;dy++) {
    const tx=x+dx,ty=y+dy,distance=(tx-point.x)**2+(ty-point.y)**2;
    if(distance>=bestDistance || tx<1 || ty<1 || tx>=scope.getMapWidth() || ty>=scope.getMapHeight()) continue;
    if(scope.getHeightLevel(tx,ty)!==height || !scope.positionIsPathable(tx,ty) || !scope.isReachable(fromX,fromY,tx,ty)) continue;
    best={x:tx,y:ty}; bestDistance=distance;
  }
  return best;
}
function onWalkableField(u) {
  return scope.positionIsPathable(Math.ceil(u.getX()),Math.ceil(u.getY()));
}
var dist = P.distance;
var own = scope.getUnits({player: me}).sort(byId);
var buildings = scope.getBuildings({player: me}).sort(byId);
var workers = own.filter(u => u.getTypeName() === 'Worker');
var army = own.filter(u => ['Archer','Catapult'].includes(u.getTypeName()));
var byID = {};
own.concat(buildings).forEach(u => { byID[id(u)] = u; });
var typed = type => buildings.filter(b => b.getTypeName() === type);
var done = type => typed(type).filter(b => !b.isUnderConstruction());
var start = S.start || scope.getStartLocationForPlayerNumber(me) || (buildings[0] && pos(buildings[0]));
if (!start) return;
S.start = {...start};
if (S.startingCastleId === undefined && done('Castle').length) S.startingCastleId=id(done('Castle')[0]);
var home = done('Castle')[0] ? pos(done('Castle')[0]) : start;
var cost = type => scope.getTypeFieldValue(type.toLowerCase(), 'cost') || 0;
const purchases=[];
let productionBlock='';
const foggedPads=new Map();
var budget = scope.getGold(), reserved = 0, blocking = '', usedWorkers = {};
var supply = scope.getCurrentSupply(), capacity = scope.getMaxSupply();
// Own player state only. getMaxSupply() is housing capacity, NOT the game's supply cap.
var cap = scope.player.supplyCap;
if (supply >= cap) S.maxed = true;

var {enemyWrappers,enemyBuildings}=observeEnemies();
pursueMainBuilders();
var visible = enemyWrappers.concat(enemyBuildings).map(u => P.snapshot(u, now));
if(openingWorkerRush())return "worker-rush";
// Against a ranged opening, screen siege with transports. A Wolf rush
// still needs the original all-ground defense unless siege appears.
if(visible.some(e=>e.type==='Wolf'||e.type==='Snake'))S.beastContact=true;
// When the opponent adds Archers after Wolves, keep an established
// ground army intact. Switch during expansion only with a solid screen.
if(S.beastContact && done('Castle').length>=3 && visible.some(e=>e.type==='Archer'))
  S.siegeTransition??=!S.filledThreeBases &&
    own.filter(u=>u.getTypeId()==='gatlinggun').length>=8;
if(visible.some(e=>e.type==='Catapult'||(e.type==='Archer' && (!S.beastContact ||
  (!S.dragonsSeen && S.siegeTransition)))))S.liftPlan=true;
if(visible.some(e=>e.type==='Barracks'))S.sawBarracks=true;
if(S.liftPlan&&!S.shipThreshold){
  S.shipThreshold=S.sawBarracks||S.filledThreeBases?2:4;
}
if(S.shipThreshold===4){
  C.workersPerMine=11;
  C.maxWorkers=44;
}
const flank=own.filter(u=>!S.mechanicalThreat && u.getTypeId()==='gyrocraft').sort(byId);
if(flank.length){
  const send=scope.order;
  scope.order=(cmd,units,target,shift)=>{
    const free=units.filter(u=>u.getTypeId()!=='gyrocraft');
    if(free.length)send(cmd,free,target,shift);
  };
}
const returningGuns=S.returningGuns=new Set();
const flight=S.flight=new Set();
if(S.liftPlan){
  const threats=visible.filter(e=>!e.building&&!e.flying&&e.damage>0&&e.type!=='Worker');
  for(const u of own){
    const kind=u.getTypeId();
    if(kind==='airship'||(['gatlinggun','catapult'].includes(kind)&&threats.some(e=>dist(pos(u),e)<15)))flight.add(id(u));
  }
  const send=scope.order;
  scope.order=(command,units,target,shift)=>{
    const free=units.filter(u=>!flight.has(id(u)));
    if(free.length)send(command,free,target,shift);
  };
}
var {memory,visibleIDs}=updateEnemyMemory(visible);
var observations = own.concat(buildings.filter(b => !b.isUnderConstruction())).map(u => P.snapshot(u, now));
var ownSnapshots = {};
observations.forEach(u => { ownSnapshots[u.id] = u; });
// A returning scout owns its Move order, including between the macro updates.
function combatOrder(name,units,target){
  if(S.armyIntel?.id!=null)units=units.filter(u=>id(u)!==S.armyIntel.id);
  if(S.returningScout)units=units.filter(u=>id(u)!==S.returningScout);
  if(S.kitingToCover)units=units.filter(u=>!S.kitingToCover[id(u)]);
  if(!units.length)return false;
  scope.order(name,units,target);
  return true;
}
function scoutCover(scout){
  const bows=army.filter(u=>u.getTypeName()==='Archer' && id(u)!==id(scout));
  const grouped=bows.filter(u=>bows.some(v=>v!==u && dist(pos(u),pos(v))<5));
  const anchors=(grouped.length?grouped:bows).slice().sort((a,b)=>dist(pos(scout),pos(a))-dist(pos(scout),pos(b))||byId(a,b));
  for(const bow of anchors){
    const p=pos(bow),q=reachableFrom(scout,p.x,p.y);
    if(q && dist(q,p)<2)return {point:q,range:bow.getEffectiveValue('range')};
  }
  return null;
}
function wolfCutsOffScout(scout,destination,cover){
  if(!cover)return false;
  const a=ownSnapshots[id(scout)],length=dist(a,destination);
  // Look one decision ahead and allow the Wolves to intercept halfway back.
  const step=Math.min(1,a.speed/Math.max(.01,length));
  const next={x:a.x+(destination.x-a.x)*step,y:a.y+(destination.y-a.y)*step};
  const gap=dist(next,cover.point);
  if(gap<cover.range*.6)return false;
  const halfway={x:(next.x+cover.point.x)/2,y:(next.y+cover.point.y)/2};
  return memory.some(e=>{
    if(e.type!=='Wolf' || now-e.seen>8)return false;
    const reach=e.speed*(1+gap/(2*a.speed))+e.range+e.radius+a.radius;
    if(dist(e,halfway)>reach)return false;
    const walk=scope.getGroundDistance(Math.ceil(e.x),Math.ceil(e.y),Math.ceil(halfway.x),Math.ceil(halfway.y));
    return (walk>0 || dist(e,halfway)<1) && walk<=reach;
  });
}
function returnScout(scout,cover){
  S.returningScout=id(scout);
  S.scoutId=null;
  delete S.orders[id(scout)];
  scope.order('Move',[scout],cover.point);
}
const activeScout=byID[S.scoutId];
if(activeScout?.getTypeName()==='Archer'){
  const cover=scoutCover(activeScout);
  if(wolfCutsOffScout(activeScout,pos(activeScout),cover)){
    returnScout(activeScout,cover);
    S.nextScout=Math.max(S.nextScout,now+C.scoutFrequency);
  }
} else if(S.returningScout){
  const scout=byID[S.returningScout],cover=scout && scoutCover(scout);
  const point=cover?.point || (scout && reachableFrom(scout,home.x,home.y));
  if(!point || dist(pos(scout),point)<(cover?cover.range*.6:3))delete S.returningScout;
  else returnScout(scout,{point});
}
var mines = scope.getBuildings({type: 'Goldmine'}).sort(byId);
S.unsafeMines=S.unsafeMines||{};
S.surveyedMines=S.surveyedMines||{};
for(const m of mines) if(scope.canSeeField(m.getX(),m.getY())) {
  const gold=m.getValue('gold');
  S.surveyedMines[id(m)]={time:now,available:gold>0,gold};
}
const surveySafe=m=>!(S.unsafeMines[m.getX()+','+m.getY()]>now);
// Neutral mines' positions are public map information; depletion is read only in vision.
var mineAvailable = m => S.surveyedMines[id(m)]?.available!==false;
var observedPower=e=>P.power(e)*(e.lastPositionCleared?0.15:1)*Math.max(0.25,1-(now-e.seen)/C.memorySeconds);
var bases = typed('Castle').map(b => {
  const p = pos(b);
  const mine = mines.filter(m => mineAvailable(m) && dist(pos(m),p) < 14).sort((a,b) => dist(pos(a),p)-dist(pos(b),p) || id(a)-id(b))[0];
  const threats = memory.filter(e => e.damage > 0 && dist(e,p) < C.threatRadius + Math.min(8,e.uncertainty));
  const threat = threats.reduce((sum,e) => sum+observedPower(e),0);
  const support = observations.filter(u => u.building && u.damage > 0 && dist(u,p)<14).reduce((sum,u) => sum+P.power(u),0);
  return {id: id(b), ...p, mine, finished: !b.isUnderConstruction(), threat, support, threats, workers: 0};
});
var totalPower = army.reduce((v,u) => v + P.power(ownSnapshots[id(u)]),0);
const screenBows=army.filter(u=>u.getTypeName()==='Archer' && bases.some(b=>dist(pos(u),b)<20));
const screenWolves=visible.filter(e=>e.type==='Wolf' && screenBows.some(b=>dist(e,pos(b))<22));
const committed=S.committedScreen??={};
// Keep a Worker on its way to its assigned Archer. Once it arrives, the
// ordinary local defense planner owns combat, recovery, and mining again.
function reachedScreenBow(w,bow){
  if(dist(pos(w),pos(bow))>3)return false;
  const path=scope.getGroundDistance(w.getX(),w.getY(),bow.getX(),bow.getY());
  return path>=0 && path<=4;
}
const arrived=S.arrivedScreen??={};
if(screenWolves.length)S.lastScreenWolf=now;
if(!screenBows.length || now-S.lastScreenWolf>3)S.arrivedScreen={};
for(const wid of Object.keys(arrived))if(!byID[wid])delete arrived[wid];
for(const wid of Object.keys(committed)){
  const bow=byID[committed[wid]],w=byID[wid];
  if(!w || !bow || !screenBows.includes(bow) || now-S.lastScreenWolf>3)delete committed[wid];
  else if(reachedScreenBow(w,bow)){
    S.arrivedScreen[wid]=true;
    delete committed[wid];
    delete S.orders[wid];
  }
  else usedWorkers[wid]=true;
}
// Overlapping Castle radii often see the same raid. Allocate a defender budget for it once.
const nearestThreatBase={};
for(const b of bases) {
  b.defenseDemand=0;
  for(const e of b.threats) {
    const previous=nearestThreatBase[e.id];
    if(!previous||dist(b,e)<dist(previous,e)||(dist(b,e)===dist(previous,e)&&b.id<previous.id)) nearestThreatBase[e.id]=b;
  }
}
for(const e of memory) {
  const b=nearestThreatBase[e.id];
  if(b) b.defenseDemand+=observedPower(e);
}
const combatSupply=army.reduce((sum,u)=>sum+scope.getTypeFieldValue(u.getTypeName().toLowerCase(),'supply'),0);
const naturalAnchor=bases.find(b=>b.id===S.naturalId && b.finished);
// Share the recovery posture between guard movement and mine staffing.
const holdTogether=!S.launched && !!naturalAnchor &&
  (army.length<=6 || combatSupply<16);
const mainCastle=done('Castle')[0];
const coveredCastle=baseId=>!holdTogether || baseId===naturalAnchor.id || baseId===id(mainCastle);
var emergency = bases.some(b => b.threat > Math.max(50,totalPower+b.support)*C.emergencyRatio);
var safeBases = bases.filter(b => b.finished && b.mine && b.threat < Math.max(70,totalPower+b.support));
if (!safeBases.length) safeBases = bases.filter(b => b.finished && b.mine);
// A surviving Castle can receive deliveries from a distant mine after its own runs dry.
if(!safeBases.length) {
  for(const b of bases.filter(b=>b.finished)) {
    const options=mines.filter(m=>mineAvailable(m) && surveySafe(m) &&
      !memory.some(e=>(e.building||e.damage>0)&&dist(e,pos(m))<14))
      .sort((a,c)=>dist(pos(a),b)-dist(pos(c),b)||id(a)-id(c));
    const worker=workers.find(onWalkableField);
    if(!worker) continue;
    const mine=options.slice(0,6).find(m=>{
      const edge=reachableFrom(worker,m.getX(),m.getY());
      return edge && dist(edge,pos(m))<4;
    });
    if(mine) safeBases.push({...b,mine,remote:true});
  }
}

// Keep the scripted opening until the third Castle is established. Foundations
// count as future mines, and several Castles sharing one mine count only once.
const chat=scope.chatMessages || [];
let opening=S.archerOpening && S.phase<4 ? twoBarracksArchers() : regularOpening();
const postOpening=opening.postOpening();
// Recovery miners still count at their assigned mine, but cannot be borrowed
// for a transfer, construction, or a combat job while the Wolves are here.
const wallMineReservations=S.woundedWallMiners || {};
const keepWallMiners=!postOpening && S.is2Den && bases.length<=2 && S.naturalOpening?.wall?.pocket &&
  visible.some(e=>e.type==='Wolf' && bases.some(b=>dist(e,b)<18));
for(const [wid,mine] of Object.entries(wallMineReservations)){
  const w=byID[wid];
  if(!keepWallMiners || !w || w.getCurrentHP()>w.getEffectiveValue('hp')*.25 ||
     !bases.some(b=>b.finished && b.mine && id(b.mine)===mine)){
    delete wallMineReservations[wid];
    continue;
  }
  usedWorkers[wid]=true;
  for(const [site,repair] of Object.entries(S.repairs))if(repair.worker===Number(wid))delete S.repairs[site];
}

if(postOpening && done('Barracks').length>=C.threeBaseBarracks) S.economicTech=true;
const researching=(building,name)=>typed(building).some(b=>b.getUnitTypeNameInProductionQueAt(1)===name);
const started=(building,name)=>scope.getUpgradeLevel(name)>0 || researching(building,name);
if(opening.fourthMineReady() || (S.filledThreeBases && done('Castle').length>=3 &&
  own.filter(u=>u.getTypeId()==='catapult').length>=2)) S.fourMineEconomy=true;
const miningGoal=S.fourMineEconomy ? C.expansion.sustainedMiningBases : C.expansion.openingMiningBases;
const lowMine=m=>S.surveyedMines[id(m)]?.gold<C.expansion.lowMineGold;
const healthyMines=new Set(bases.filter(b=>b.mine && !lowMine(b.mine)).map(b=>id(b.mine)));
const needMiningBase=postOpening && healthyMines.size<miningGoal;
const startMiningBase=needMiningBase && bases.every(b=>b.finished);
const finishedSites=bases.filter(b=>b.finished && b.mine);
let miningSites=finishedSites.concat(safeBases.filter(b=>b.remote));
if(postOpening) {
  // Keep the depleted line working until its replacement is available.
  const byMine=new Map();
  const safeIds=new Set(safeBases.map(b=>b.id));
  miningSites.sort((a,b)=>Number(!safeIds.has(a.id))-Number(!safeIds.has(b.id)) ||
    Number(lowMine(a.mine))-Number(lowMine(b.mine)) || a.id-b.id);
  for(const b of miningSites) if(!byMine.has(id(b.mine))) byMine.set(id(b.mine),b);
  miningSites=Array.from(byMine.values()).slice(0,miningGoal);
  safeBases=safeBases.filter(b=>miningSites.some(site=>site.id===b.id));
}

if(holdTogether) {
  miningSites=miningSites.filter(b=>coveredCastle(b.id));
  safeBases=safeBases.filter(b=>coveredCastle(b.id));
  if(!safeBases.length) safeBases=miningSites.filter(b=>b.finished && b.mine && !b.remote);
}

// All repeated orders pass through a short deterministic lease, avoiding order oscillation.
function order(name, units, target, seconds) {
  for (const u of units) {
    if(mainRaiderGuards?.has(id(u)))continue;
    if(forwardMembers?.has(id(u)) || S.wallSeats?.[id(u)] || committed[id(u)])continue;
    if(blockWorkerPursuit(u,name,target))continue;
    const key = name + ':' + (target && target.unit ? id(target.unit) : target ? Math.round(target.x*2)+','+Math.round(target.y*2) : '');
    const previous = S.orders[id(u)];
    if (previous && previous.key === key && now-previous.time < (seconds || 3)) continue;
    if(!combatOrder(name,[u],target))continue;
    S.orders[id(u)] = {key,time: now};
  }
}

function builderNear(point, allowScout, candidates = workers) {
  return candidates.filter(w => !usedWorkers[id(w)] && (allowScout || id(w)!==S.scoutId) &&
    !Object.values(S.pending).some(p => p.worker===id(w)) &&
    !Object.values(S.repairs).some(r => r.worker===id(w)) &&
    !/^Build |^Repair$/.test(w.getCurrentOrderName() || '') && onWalkableField(w))
    .sort((a,b) => dist(pos(a),point)-dist(pos(b),point) || id(a)-id(b))[0];
}

// Reserve cage defenders before a new construction or mining assignment can take them.
const cageTargets = defendWorkerCages();
const workerPlan=planWorkerDefence(cageTargets);
const {workerRush}=workerPlan;
const abandonedHouses=releaseForwardWorkers(workerPlan,'Build Workshop');

// Reconcile actual investments, pending orders and stopped construction each update.
const buildersAtSite=new Map();
function replaceBuilder(building,departing) {
  const site=pos(building), key=id(building);
  delete S.repairs[key];
  if(isTwoDenTower(building))return;
  const donors=bases.filter(b=>b.finished && b.mine)
    .sort((a,b)=>dist(pos(a.mine),site)-dist(pos(b.mine),site)||a.id-b.id);
  for(const base of donors) {
    const miners=workers.filter(w=>id(w)!==departing && S.jobs[id(w)]===base.id && w.getCurrentOrderName()==='Mine' &&
      !S.naturalCrew?.workers.includes(id(w)) && !S.constructionRecovery[id(w)]);
    const miner=builderNear(site,false,miners);
    if(!miner) continue;
    const crew=S.naturalCrew;
    const screen=crew?.castle===key && builderNear(site,false,crew.workers.map(wid=>byID[wid]).filter(w=>
      w && id(w)!==departing && !S.constructionRecovery[id(w)] && dist(pos(w),site)<10 &&
      !visible.some(e=>e.damage>0 && e.targetId===id(w))));
    const w=screen || miner;
    const approach=reachableFrom(w,site.x,site.y);
    if(!approach || dist(approach,site)>5) continue;
    order('Repair',[w],{unit:building},1);
    S.repairs[key]={worker:id(w),time:now};
    usedWorkers[id(w)]=true;
    if(screen) {
      crew.workers[crew.workers.indexOf(id(screen))]=id(miner);
      delete S.mineralScreens?.[id(screen)];
    }
    break;
  }
}
const recovering=S.constructionRecovery || (S.constructionRecovery={});
const naturalFoundation=bases.find(b=>!b.finished && bases.length===2 && b.id!==S.startingCastleId);
for(const w of workers) {
  const wid=id(w),a=ownSnapshots[wid];
  if(wallMineReservations[wid])continue;
  if(!recovering[wid] && (!naturalFoundation || dist(a,naturalFoundation)>19 ||
    w.getCurrentOrderName()==='Repair' || a.hp===a.maxHP)) continue;
  const pressing=visible.filter(e=>e.damage>0 && P.edge(e,a)<e.range+e.speed*2);
  const focused=pressing.filter(e=>e.targetId===wid);
  // Include the time it takes to fall back into the nearest Archer's line.
  const bows=army.filter(u=>u.getTypeName()==='Archer' && dist(pos(u),a)<16);
  const coverDistance=bows.length?Math.min(...bows.map(u=>dist(pos(u),a))):0;
  const retreatTicks=40+20*coverDistance/a.speed;
  const exposure=focused.reduce((sum,e)=>sum+Math.max(e.damageFloor,e.damage-Math.max(0,a.armor-e.penetration))*
    (1+Math.floor(retreatTicks/e.cooldown)),0);
  const guard=ownSnapshots[S.wallGuard], defending=naturalFoundation && S.investments[naturalFoundation.id]?.defendingBuilder===wid;
  const guarded=defending && guard && dist(a,guard)<=6 && focused.every(e=>e.type==='Wolf');
  const danger=guarded ? 2*focused.reduce((sum,e)=>sum+e.damage,0) : exposure;
  if(focused.length && a.hp<a.maxHP && (a.hp<=danger ||
    (focused.some(e=>e.type!=='Wolf') && !S.naturalCrew?.workers.includes(wid)))) recovering[wid]=now;
  if(recovering[wid]===undefined) continue;
  if(!pressing.length && now-recovering[wid]>=2) {delete recovering[wid];continue;}
  const base=bases.filter(b=>b.finished && b.mine).sort((l,r)=>dist(l,a)-dist(r,a))[0];
  if(base) {
    order('Mine',[w],{unit:base.mine},1); usedWorkers[wid]=true;
    S.jobs[wid]=base.id; S.jobMines[wid]=id(base.mine);
  }
}
buildings.forEach(b => {
  const key = id(b), old = S.investments[key], left = b.getValue('buildTicksLeft');
  if (!old) S.investments[key] = {type:b.getTypeName(), status:'pending', lastProgress:now, left};
  const record = S.investments[key];
  if (b.isUnderConstruction()) {
    const hp = b.getCurrentHP(), hit = b.getLastAttack();
    if (record.foundationSeenAt === undefined) record.foundationSeenAt = now;
    const losingHealth = hp < record.foundationHP;
    record.foundationHP = hp;
    if (hp < 100 && losingHealth && now - record.foundationSeenAt >= 3 && hit && now - hit.time <= 1) {
      scope.order('Cancel', [b]);
      delete S.repairs[key];
      return;
    }
  }
  if(record.workedAt===undefined || record.left!==left) record.workedAt=now;
  if (record.left !== left) {
    record.lastProgress = now;
    delete record.waitingForDefense;
  }
  record.left = left; record.status = b.isUnderConstruction() ? 'pending' : 'completed';
  if(abandonedHouses.has(key)) {delete S.repairs[key];return;}
  if (!b.isUnderConstruction()) { delete record.defendingBuilder; delete S.repairs[key]; return; }
  const builder=byID[record.defendingBuilder] || byID[record.sideWorker] || workers.find(w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===key);
  if(builder) {
    const a=ownSnapshots[id(builder)];
    buildersAtSite.set(a.id,b);
    const relief=S.repairs[key];
    if(relief?.worker===a.id) {
      const gap=dist(a,pos(b));
      if(relief.bestGap===undefined || gap<relief.bestGap-0.5) {
        relief.bestGap=gap;
        record.lastProgress=now;
      }
    }
    const incoming=visible.filter(e=>e.targetId===a.id && e.damage>0 &&
      (b.getTypeName()==='Castle' && e.type==='Wolf' ? wolfNearBuilder(e,a) : P.edge(e,a)<=e.range+e.speed*2));
    if(key===naturalFoundation?.id && dist(a,naturalFoundation)<8 && recovering[a.id]===undefined &&
       !incoming.some(e=>e.type!=='Wolf') && a.hp>2*incoming.reduce((sum,e)=>sum+e.damage,0)){
      const wolf=foundationContact(builder,S.naturalOpening?.wall?.pocket || naturalFoundation,visible);
      if(wolf){
        delete record.sideWorker;
        record.defendingBuilder=a.id;
        usedWorkers[a.id]=true;
        record.lastProgress=now;
        if(builder.getCurrentOrderName()!=='Attack' || builder.getValue('targetUnit')?.id!==wolf.id)
          scope.order('Attack',[builder],{unit:enemyWrappers.find(u=>id(u)===wolf.id)});
        return;
      }
    }
    if(key===naturalFoundation?.id && !incoming.length && recovering[a.id]===undefined &&
       record.sideAttempted!==a.id && positionCastleBuilder(builder,b,record,S.naturalOpening?.wall))return;
    if(record.defendingBuilder!==undefined || record.sideWorker!==undefined){
      if(record.sideWorker!==undefined)record.sideAttempted=a.id;
      delete record.sideWorker;
      delete record.defendingBuilder;
      if(recovering[a.id]!==undefined){replaceBuilder(b,a.id);return;}
      if(!incoming.length){
        scope.order('Repair',[builder],{unit:b});
        usedWorkers[a.id]=true;
        record.lastProgress=now;
        return;
      }
    }
    const danger=isTwoDenTower(b) ? incoming.reduce((n,e)=>n+e.damage,0)*2>=a.hp :
      incoming.length>1 || a.hp<a.maxHP;
    if(incoming.length && left>20 && danger) {
      const mine=bases.filter(base=>base.finished && base.mine).sort((l,r)=>dist(l,a)-dist(r,a))[0];
      if(mine) {
        recovering[a.id]=now;
        order('Mine',[builder],{unit:mine.mine},1);
        S.jobs[a.id]=mine.id; S.jobMines[a.id]=id(mine.mine); usedWorkers[a.id]=true;
        replaceBuilder(b,a.id);
        record.lastProgress=now;
        return;
      }
    }
  }
  if (!isTwoDenTower(b) && now-record.lastProgress >= C.stalledBuildSeconds) {
    const previous = S.repairs[key];
    // A stalled expansion can keep drawing fresh miners into the same raid.
    // Resume after a clear observation, a short memory timeout, or the arrival of guards.
    if(b.getTypeName()==='Castle') {
      const site=pos(b);
      const pressure=memory.filter(e=>!e.building&&e.type!=='Worker'&&e.damage>0&&!e.lastPositionCleared&&
        now-e.seen<25&&dist(e,site)<13)
        .reduce((sum,e)=>sum+P.power(e),0);
      const cover=observations.filter(u=>u.type!=='Worker'&&u.damage>0&&dist(u,site)<12)
        .reduce((sum,u)=>sum+P.power(u),0);
      if(pressure>0 && pressure*C.defenseMargin>cover) {
        record.waitingForDefense=true;
        const returning=previous&&byID[previous.worker];
        if(returning) { move(returning,home); usedWorkers[id(returning)]=true; }
        delete S.repairs[key];
        S.stats.deferredCastleRepairs=(S.stats.deferredCastleRepairs||0)+1;
        return;
      }
    }
    let w = previous && byID[previous.worker];
    if(b.getTypeName()==='Workshop' && now-record.workedAt>=C.buildRetrySeconds){
      const others=workers.filter(u=>id(u)!==previous?.worker && !recovering[id(u)] &&
        !visible.some(e=>e.damage>0 && e.targetId===id(u)));
      const relief=builderNear(pos(b),false,others);
      if(relief && (!w || dist(pos(relief),pos(b))+1<dist(pos(w),pos(b))))w=relief;
    }
    if (!w || (previous && now-previous.time > C.buildRetrySeconds)) w = builderNear(pos(b));
    if (w) {
      order('Repair',[w],{unit:b},4); usedWorkers[id(w)] = true;
      S.repairs[key] = {worker:id(w),time:now}; record.lastProgress = now;
      S.stats.recoveredBuilds++;
    }
  }
});
Object.keys(S.investments).forEach(key => {
  const r=S.investments[key];
  if (!byID[key] && r.status!=='lost') { r.status='lost'; r.lostAt=now; S.stats.lostBuildings++; delete S.repairs[key]; }
});
Object.keys(S.pending).forEach(type => {
  const p = S.pending[type];
  const appeared = typed(type).some(b => { const q=b.getBuildPosition(); return q.x===p.x&&q.y===p.y; });
  if (appeared) {
    if(p.fallbackHouse){
      const fallback=typed('House').find(b=>{const q=b.getBuildPosition();return q.x===p.x && q.y===p.y;});
      S.fallbackHouse=id(fallback);
    }
    delete S.pending[type]; return;
  }
  const builder=byID[p.worker], active=builder && builder.getCurrentOrderName()===scope.buildOrderName(type);
  const plan=S.naturalOpening;
  // A rejected foundation is refunded before the next CPU update. Its mobile
  // blocker may already have left by the time the builder is idle again.
  if(type==='Castle' && bases.length===1 && builder && !active && now>p.time &&
     plan?.wall && plan.castle?.x===p.x && plan.castle.y===p.y &&
     (plan.castleRetries||0)<2 && scope.canBuildAt(p.x,p.y,'castle')){
    plan.castleRetries=(plan.castleRetries||0)+1;
    delete S.pending.Castle;
    return;
  }
  // A Wolf can enter the footprint after the order. Retry the same site
  // immediately when the engine refunds this opening Castle.
  if(type==='Castle' && bases.length===1 && builder && !active && castleSiteWolf(p)){
    delete S.pending.Castle;
    return;
  }
  if(active) {
    const d=dist(pos(builder),p);
    if(p.bestDistance===undefined || d+1<p.bestDistance) { p.bestDistance=d; p.lastProgress=now; }
  }
  let retry=C.buildRetrySeconds;
  if(type==='House' && capacity-supply<=4) retry=Math.min(retry,8);
  if(active && dist(pos(builder),p)<5) retry=Math.min(retry,C.stalledBuildSeconds+1);
  if (!builder || (!active && now-p.time>2) || now-(p.lastProgress||p.time)>retry) {
    if(type==='Workshop') S.workshopRetry={x:p.x,y:p.y};
    if (active) order('Stop',[builder],null,1);
    delete S.pending[type]; S.stats.failedBuilds++; S.spotTry+=7;
    const rejected=type==='Castle'?plan?.castle:plan?.wall?.[type];
    if(rejected && rejected.x===p.x && rejected.y===p.y) abandonOpeningSite(plan,type);
  } else usedWorkers[p.worker]=true;
});

const mapIntel=S.mapIntel ||= createMapIntel(scope,start,mines,dist);
function homeSideMine(m){return enemyStarts.every(e=>dist(e,pos(m))>dist(home,pos(m)));}
const enemyStarts=mapIntel.known;
const excludedMines=expansionExclusions();
const expansionMines=mines.filter(m=>!excludedMines.has(id(m)));

// The scout records its approach so the rendezvous is on a route it actually walked.
function groupedScout() {
  const state=S.groupedScout ||= {trail:[],checked:[],rallies:{}};
  const owned=new Set();
  const military=visible.filter(e=>!e.building && e.type!=='Worker' && e.damage>0);
  if(military.length && state.firstMilitary===undefined) state.firstMilitary=now;
  if(state.finished || now<210 || !enemyStarts.length) return owned;
  const enemy=enemyStarts[0];
  let detachment=army.filter(u=>!mainRaiderGuards.has(id(u)));
  let bows=detachment.filter(u=>u.getTypeName()==='Archer');
  const finish=reason=>{
    state.finished=reason;
    state.ended=now;
    state.forward=false;
    for(const key of Object.keys(state.rallies)) delete S['militaryRally'+key];
    return owned;
  };
  if(!state.departed) {
    if(state.firstMilitary!==undefined) return finish('military before departure');
    if(!bows.length) return owned;
    state.scout=id(bows[0]);
    state.departed=now;
  }
  const claim=u=>{
    owned.add(id(u));
    delete S.wallSeats?.[id(u)];
    if(id(u)===S.scoutId) { S.scoutId=null; S.nextScout=now+10; }
  };
  const walk=(u,p)=>{
    const q=reachableFrom(u,Math.round(p.x),Math.round(p.y));
    if(q) combatOrder('Move',[u],q);
  };
  if(!state.forward) {
    const scout=byID[state.scout];
    if(!scout || mainRaiderGuards.has(id(scout))) return finish('scout unavailable');
    const sorted=mines.slice().sort((a,b)=>dist(pos(a),enemy)-dist(pos(b),enemy)||byId(a,b));
    const sites=sorted.slice(2,4).sort((a,b)=>dist(pos(a),pos(sorted[1]))-dist(pos(b),pos(sorted[1]))||byId(a,b));
    sites.push(...sorted.slice(4).filter(m=>dist(pos(m),enemy)<=dist(pos(m),home)));
    const site=sites.find(m=>!state.checked.includes(id(m)));
    if(!site || now-state.departed>150) return finish('survey complete');
    if(military.some(e=>dist(e,pos(scout))<14)) return finish('guarded approach');
    // Recognize an expansion seen en route, even when another mine was the destination.
    const castle=enemyBuildings.find(b=>{
      if(b.getTypeName()!=='Castle') return false;
      const nearest=sorted.reduce((best,m)=>dist(pos(m),pos(b))<dist(pos(best),pos(b))?m:best);
      return sites.includes(nearest) && dist(pos(nearest),pos(b))<14;
    });
    claim(scout);
    if(!castle) {
      if(!state.trail.length || dist(pos(scout),state.trail.at(-1))>2) state.trail.push(pos(scout));
      if(state.survey?.mine!==id(site)) {
        const offsets=[[0,0],[0,8],[8,0],[0,-8],[-8,0],[6,6],[6,-6],[-6,6],[-6,-6]];
        const approachDistance=([dx,dy])=>dist(pos(scout),{x:site.getX()+dx,y:site.getY()+dy});
        offsets.sort((a,b)=>approachDistance(a)-approachDistance(b));
        state.survey={mine:id(site),step:0,offsets};
      }
      const survey=state.survey, offsets=survey.offsets;
      if(!survey.arrived && dist(pos(scout),pos(site))<15) survey.arrived=now;
      while(survey.step<offsets.length && (!survey.arrived || now-survey.arrived<24)) {
        const [dx,dy]=offsets[survey.step], x=Math.round(site.getX()+dx),y=Math.round(site.getY()+dy);
        if(x>0 && y>0 && x<scope.getMapWidth() && y<scope.getMapHeight() && !scope.canSeeField(x,y)){
          const q=mineSurveyTile(scout,{x,y},pos(site)) || reachableFrom(scout,x,y);
          if(q && dist(pos(scout),q)>1.5 && !(survey.arrived && survey.step===survey.moving && now-Math.max(survey.since,survey.arrived)>10)){
            if(survey.moving!==survey.step){survey.moving=survey.step;survey.since=now;}
            walk(scout,q);
            return owned;
          }
        }
        survey.step++;
      }
      state.checked.push(id(site));
      return owned;
    }
    if(done('Castle').length<3){
      walk(scout,home);
      return finish('enemy expansion located before third mine');
    }
    state.forward=true;
    state.contact=now;
    state.target=pos(castle);
    state.meet=state.trail.slice().reverse().find(p=>dist(p,state.target)>=19 && dist(p,pos(scout))>=8) || home;
    state.route=state.trail.slice(0,state.trail.indexOf(state.meet)+1);
    if(!state.route.length) state.route.push(state.meet);
    state.rally=state.meet;
  }
  // Account for every reinforcement; only the units at the front share combat orders.
  if(!detachment.length || (military.some(e=>bases.some(b=>b.finished && dist(e,b)<16)) && emergency))
    return finish('home defence or army lost');
  if(!state.handoff && state.firstAttack && S.phase>=3 && done('Castle').length===2 && budget>=cost('Castle')) {
    state.handoff=now;
  }
  if(state.handoff) {
    if(done('Castle').length>=3) {
      state.thirdComplete ??=now;
      if(!state.formed || bows.length<3 || now-(state.lastContact || state.thirdComplete)>35)
        return finish('forward group needs to regroup');
      // The third Castle can mine without recalling an army in contact.
      // Leave newly produced home units available for later expansion escorts.
      if(startMiningBase || S.expansionMission?.number>=4) {
        const reserve=detachment.filter(u=>dist(pos(u),home)<dist(pos(u),state.front))
          .sort((a,b)=>dist(pos(a),home)-dist(pos(b),home)||byId(a,b)).slice(0,4);
        detachment=detachment.filter(u=>!reserve.includes(u));
        bows=detachment.filter(u=>u.getTypeName()==='Archer');
      }
    }
  }
  for(const u of detachment) claim(u);
  const center=units=>({x:units.reduce((n,u)=>n+u.getX(),0)/units.length,y:units.reduce((n,u)=>n+u.getY(),0)/units.length});
  let core=[];
  if(!state.formed) {
    core=bows.filter(u=>dist(pos(u),state.meet)<7);
    if(core.length>=4) {
      state.formed=now;
      state.firstGroup=core.map(id);
      state.front=center(core);
    }
  }
  if(state.formed) {
    const close=bows.filter(u=>dist(pos(u),state.front)<12);
    if(close.length) {
      const lead=close.slice().sort((a,b)=>dist(pos(a),state.front)-dist(pos(b),state.front)||byId(a,b))[0];
      core=close.filter(u=>dist(pos(u),pos(lead))<10);
      state.front=center(core);
    } else {
      state.formed=0;
      state.meet=state.rally;
      core=[];
    }
  }
  if(state.formed) {
    const front=state.front;
    // Keep the route from our side of the map to the current group. Trim the
    // outward leg as the group backtracks, so the rally stays behind the bows.
    const route=state.route;
    const near=route.findIndex(p=>dist(front,p)<3);
    if(near>=0) route.length=near+1;
    if(dist(front,route.at(-1))>=2) route.push({...front});
    function backAlongRoute(distance) {
      let previous=front;
      for(let i=route.length-1;i>=0;i--) {
        distance-=dist(previous,route[i]);
        if(distance<=0) return route[i];
        previous=route[i];
      }
      return route[0];
    }
    const nearby=enemyWrappers.filter(u=>dist(pos(u),front)<23);
    const dangerous=nearby.filter(u=>u.getTypeName()!=='Worker' || dist(pos(u),front)<10);
    const priority=u=>u.getTypeName()==='Catapult'?0:u.getTypeName()==='Worker'?2:1;
    const goal=nearby.slice().sort((a,b)=>priority(a)-priority(b)||dist(pos(a),front)-dist(pos(b),front)||byId(a,b))[0];
    const building=enemyBuildings.slice().sort((a,b)=>dist(pos(a),front)-dist(pos(b),front)||byId(a,b))[0];
    // Read the enemy's motion relative to a fixed point. Our own retreat
    // should not make a pursuing Worker appear to have turned away.
    const previous=state.lastEnemyPositions || {};
    const pursuing=dangerous.filter(e=>{
      if(!core.some(a=>dist(pos(e),pos(a))<6)) return false;
      const old=previous[id(e)];
      return !old || dist(pos(e),front)<=dist(old,front)+.25 ||
        core.some(a=>dist(pos(e),pos(a))<2.8);
    });
    state.lastEnemyPositions=Object.fromEntries(nearby.map(u=>[id(u),pos(u)]));
    const contact=pursuing.some(e=>core.some(a=>dist(pos(e),pos(a))<4.5));
    // A mine remains a useful place to regain vision when Workers have
    // disappeared. Walking to its edge avoids auto-attacking an empty Barracks.
    const mineAt=p=>mines.slice().sort((a,b)=>dist(pos(a),p)-dist(pos(b),p)||byId(a,b))[0];
    const exposedCastle=enemyBuildings.filter(b=>b.getTypeName()==='Castle')
      .sort((a,b)=>dist(pos(a),front)-dist(pos(b),front)||byId(a,b))[0];
    if(exposedCastle) state.target=pos(exposedCastle);
    else if(scope.canSeeField(state.target.x,state.target.y)) state.target=enemy;
    if(nearby.length || exposedCastle && dist(pos(exposedCastle),front)<16) state.lastContact=now;
    const mine=mineAt(state.target);
    const searchPoint=mine ? pos(mine) : state.target;
    const target=goal;
    const ready=core.filter(a=>ownSnapshots[id(a)].ready<=2);
    // A chasing Worker can be shot during the withdrawal without turning
    // uphill to follow it. Concentrate ready bows on a single in-range unit.
    const shots=nearby.map(u=>{
      const snapshot=P.snapshot(u,now);
      const shooters=ready.filter(a=>P.edge(ownSnapshots[id(a)],snapshot)<=ownSnapshots[id(a)].range);
      return {u,shooters};
    }).filter(s=>s.shooters.length>=Math.ceil(core.length/2));
    shots.sort((a,b)=>priority(a.u)-priority(b.u) || a.u.getCurrentHP()-b.u.getCurrentHP() ||
      b.shooters.length-a.shooters.length || byId(a.u,b.u));
    if(state.withdraw && (!pursuing.length || dist(front,state.withdraw)<3)) {
      if(!pursuing.length && goal) state.earlyTurns=(state.earlyTurns||0)+1;
      delete state.withdraw;
    }
    if(!state.withdraw && contact && ready.length<Math.ceil(core.length/2))
      state.withdraw=backAlongRoute(6);
    if(state.withdraw) {
      const shot=shots[0];
      const firing=new Set(shot?.shooters || []);
      if(shot) combatOrder('Attack',shot.shooters,{unit:shot.u});
      for(const u of core) if(!firing.has(u)) walk(u,state.withdraw);
      state.kites=(state.kites||0)+1;
    } else if(target) {
      const focus=shots[0]?.u || target;
      const switching=core.filter(a=>a.getCurrentOrderName()!=='Attack' || a.getValue('targetUnit')?.id!==id(focus));
      if(switching.length) combatOrder('Attack',switching,{unit:focus});
      state.firstAttack ??=now;
    } else {
      if(dist(front,searchPoint)>5) for(const u of core) walk(u,searchPoint);
      else if(building && building.getTypeName()==='Castle') combatOrder('Attack',core,{unit:building});
      else for(const u of core) walk(u,exposedCastle ? pos(exposedCastle) : enemy);
    }
    const back=backAlongRoute(7);
    const rally=reachableFrom(core[0],Math.round(back.x),Math.round(back.y));
    if(rally && dist(rally,state.rally)>3) state.rally=rally;
    for(const cat of detachment.filter(u=>u.getTypeName()==='Catapult' && dist(pos(u),front)<22)){
      const self=ownSnapshots[id(cat)];
      const safe=nearby.filter(u=>!self.friendlyFire || !detachment.some(a=>dist(pos(a),pos(u))<self.splash+ownSnapshots[id(a)].radius));
      const distance=u=>Math.max(0,dist(pos(cat),pos(u))-self.radius-u.getEffectiveValue('radius'));
      const fireable=safe.filter(u=>distance(u)<=self.range && distance(u)>=self.minRange);
      const pool=fireable.length ? fireable : safe;
      const siegeTarget=pool.sort((a,b)=>priority(a)-priority(b)||a.getCurrentHP()-b.getCurrentHP()||distance(a)-distance(b)||byId(a,b))[0] ||
        (!nearby.length && exposedCastle && dist(pos(exposedCastle),front)<10 ? exposedCastle : null);
      if(siegeTarget) {
        if(cat.getCurrentOrderName()!=='Attack' || cat.getValue('targetUnit')?.id!==id(siegeTarget))
          scope.order('Attack',[cat],{unit:siegeTarget});
        state.siegeJoined ??=now;
      } else walk(cat,state.rally);
      core.push(cat);
    }
  }
  const inAction=new Set(state.formed?core.map(id):[]);
  for(const u of detachment) if(!inAction.has(id(u))) {
    if(dist(pos(u),state.rally)>2.5) walk(u,state.rally);
    else if(!state.formed && u.getCurrentOrderName()!=='Hold Position') combatOrder('Hold Position',[u]);
  }
  for(const b of done('Barracks').concat(done('Workshop'))) {
    const last=state.rallies[id(b)];
    if(!last || dist(last,state.rally)>2) {
      combatOrder('Move',[b],state.rally);
      state.rallies[id(b)]={...state.rally};
    }
  }
  return owned;
}

var mainRaiderGuards=pursueMainRaider();
var forwardMembers=groupedScout();
observeTwoDen();
const earlyDens=C.emergencySecondBarracks && now<165 && memory.filter(e=>e.type==='Wolves Den'&&now-e.seen<60).length>=2;
function crowdsRamp(x,y,size) {
  const cache=S.rampSites||(S.rampSites={});
  const key=x+','+y+','+size;
  if(cache[key]!==undefined) return cache[key];
  const gap=C.rampClearance;
  for(let tx=x-gap;tx<x+size+gap;tx++) {
    for(let ty=y-gap;ty<y+size+gap;ty++) {
      if(scope.fieldIsRamp(tx,ty)) return cache[key]=true;
    }
  }
  return cache[key]=false;
}

let castleSurvey=null, castleReserve=0;
const buildingDeniesMine=(enemy,mine)=>enemy.building && dist(enemy,mine)<13;
if(S.naturalOpening===undefined && bases.length===1 && !S.raiderOpening && !S.archerOpening)
  S.naturalOpening=planNaturalOpening();
const openingPlan=!S.proxyOpening && !S.raiderOpening && !S.archerOpening && S.naturalOpening;
if(openingPlan && (openingPlan.fallbackWall || openingPlan.wall) && bases.length===2){
  const castle=typed('Castle').find(b=>id(b)!==S.startingCastleId);
  const pad=castle?.getBuildPosition(),layout=openingPlan.fallbackWall || openingPlan.wall;
  if(pad && (openingPlan.fallbackWall || layout.Castle.x!==pad.x || layout.Castle.y!==pad.y)){
    openingPlan.wall=offsetCastlePocket(openingPlan,layout,castle);
    openingPlan.castle={x:pad.x,y:pad.y};
    delete openingPlan.fallbackWall;
  }
}
if(openingPlan) for(const type of ['House','Barracks','Castle']){
  if(type==='Castle'?bases.length>=2:typed(type).length>0) openingPlan.completed[type]=true;
}
const recentWolfRaid=memory.filter(e=>e.type==='Wolf' && !e.lastPositionCleared && now-e.seen<=45 &&
  bases.some(b=>dist(e,b)<32)).length;
const coverThird=bases.length===2 && !S.pending.Castle && recentWolfRaid>=5 &&
  (army.filter(u=>u.getTypeId()==='gatlinggun').length<6 || !army.some(u=>u.getTypeId()==='catapult'));
const expansionMission=S.expansionMission=coverThird?null:planOpeningExpansion();
const missionBuilder=expansionMission && byID[expansionMission.builder];
const independentNatural=expansionMission?.independentBuilder && !S.proxyOpening;
if(expansionMission) {
  S.scoutId=null;
  if(missionBuilder && !S.pending.Castle && bases.length<expansionMission.number) usedWorkers[id(missionBuilder)]=true;
}
function onFootprint(a,p,size) {
  return a.x>=p.x-1-a.radius && a.x<=p.x-1+size+a.radius &&
    a.y>=p.y-1-a.radius && a.y<=p.y-1+size+a.radius;
}
function canClearSite(a) {
  return !a.building && !a.flying && a.speed>0 &&
    !/^Build |^Repair$/.test(byID[a.id].getCurrentOrderName()||'');
}

// The scout and the opening fallback rank mines by the same walk from home.
function mineRouteCosts(scout,points) {
  const from=reachableFrom(scout,home.x,home.y), costs={};
  if(from) for(const p of points) {
    const to=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
    const length=to && dist(to,p)<4 ? scope.getGroundDistance(from.x,from.y,to.x,to.y) : -1;
    costs[p.x+','+p.y]=length>=0?length:Infinity;
  }
  return costs;
}
const compareHomeDistance=(a,b)=>dist(a,home)-dist(b,home)||a.x-b.x||a.y-b.y;

// Classify points against the wall the opening planner actually selected.

function compactPlacement(p,size,type) {
  const rect=(b)=>({...b.getBuildPosition(),n:b.getFieldValue('size'),type:b.getTypeName()});
  const near=buildings.map(rect).filter(b=>p.x+size+C.buildingGap>b.x && b.x+b.n+C.buildingGap>p.x &&
    p.y+size+C.buildingGap>b.y && b.y+b.n+C.buildingGap>p.y);
  if(!near.length)return type!=='Workshop' || wideExit({x:p.x,y:p.y,n:size});
  if(near.some(b=>p.x+size>b.x && b.x+b.n>p.x && p.y+size>b.y && b.y+b.n>p.y))return false;
  for(const base of bases){
    if(!base.mine)continue;
    const m=pos(base.mine),dx=m.x-base.x,dy=m.y-base.y;
    for(let i=0;i<size;i++)for(let j=0;j<size;j++){
      const x=p.x+i-.5,y=p.y+j-.5,t=Math.max(0,Math.min(1,((x-base.x)*dx+(y-base.y)*dy)/(dx*dx+dy*dy||1)));
      if(Math.hypot(x-base.x-t*dx,y-base.y-t*dy)<2)return false;
    }
  }
  function open(x,y){return !(x>=p.x&&x<p.x+size&&y>=p.y&&y<p.y+size) && x>0&&y>0&&x<scope.getMapWidth()-1&&y<scope.getMapHeight()-1&&scope.positionIsPathable(x,y);}
  function square(x,y,n){for(let i=0;i<n;i++)for(let j=0;j<n;j++)if(!open(x+i,y+j))return false;return true;}
  function wideExit(b){for(let i=0;i<b.n-1;i++)if(square(b.x+i,b.y-2,2)||square(b.x+i,b.y+b.n,2)||square(b.x-2,b.y+i,2)||square(b.x+b.n,b.y+i,2))return true;return false;}
  if(!near.concat({...p,n:size,type}).filter(b=>['Castle','Workshop','Barracks'].includes(b.type)).every(wideExit))return false;
  // Every usable approach around the proposed footprint must still connect locally,
  // both for a Worker and for a two-tile-wide unit.
  for(const n of [1,2]){
    const loX=p.x-n,loY=p.y-n,hiX=p.x+size,hiY=p.y+size;
    const edges=[];
    for(let x=loX;x<=hiX;x++)for(let y=loY;y<=hiY;y++){
      if((x===loX||x===hiX||y===loY||y===hiY)&&square(x,y,n))edges.push([x,y]);
    }
    if(!edges.length)return false;
    const pending=[edges[0]],visited=new Set([edges[0].join(',')]);
    for(let i=0;i<pending.length;i++){
      const [x,y]=pending[i];
      for(const [a,b] of [[x-1,y],[x+1,y],[x,y-1],[x,y+1]]){
        if(a<loX-2||a>hiX+2||b<loY-2||b>hiY+2)continue;
        const k=a+','+b;if(!visited.has(k)&&square(a,b,n)){visited.add(k);pending.push([a,b]);}
      }
    }
    if(!edges.every(e=>visited.has(e.join(','))))return false;
  }
  return true;
}

function shelteredByOpeningWall(p,wall) {
  if(!wall?.pocket || !wall.House || !wall.Castle)return false;
  const house={x:wall.House.x,y:wall.House.y},castle={x:wall.Castle.x+1,y:wall.Castle.y+1};
  if(dist(home,p)<=15 && dist(home,p)<dist(castle,p))return true;
  if(dist(castle,p)>15)return false;
  const side=q=>(castle.x-house.x)*(q.y-house.y)-(castle.y-house.y)*(q.x-house.x);
  const axis={x:castle.x-house.x,y:castle.y-house.y};
  const along=((p.x-house.x)*axis.x+(p.y-house.y)*axis.y)/(axis.x*axis.x+axis.y*axis.y||1);
  return along>=-.15 && along<=1.15 && side(wall.pocket)*side(p)>0;
}
function placement(type,base) {
  const size = scope.getTypeFieldValue(type.toLowerCase(),'size') || 3;
  const rushBuilding=workerRush && (type==='House' || type==='Barracks');
  if(rushBuilding)base=home;
  if(!rushBuilding && openingPlan && !openingPlan.completed[type] &&
     (type!=='Castle' || (independentNatural && expansionMission.mine===openingPlan.mine))){
    const planned=type==='Castle'?openingPlan.castle:openingPlan.wall?.[type];
    if(planned){
      const {x,y}=planned;
      const firstHouse=type==='House' && !typed('House').length;
      const assigned=firstHouse && byID[openingPlan.houseBuilder];
      const w=assigned && !usedWorkers[id(assigned)] ? assigned :
        type==='Castle'?missionBuilder:builderNear(planned,true);
      if(!w)return null;
      if(firstHouse){
        const price=cost('House');
        if(budget<price)reserved=Math.max(reserved,price);
        if(w!==assigned && budget<price){
          const deposits=openingPlan.houseDeposits??=[];
          deposits.push({time:now,gold:scope.getMinedGold()});
          while(deposits.length>1 && deposits[1].time<=now-8) deposits.shift();
          const income=(scope.getMinedGold()-deposits[0].gold)/Math.max(1,now-deposits[0].time);
          const destination=reachableFrom(w,x+1,y+1);
          const walk=destination && scope.getGroundDistance(w.getX(),w.getY(),destination.x,destination.y);
          const speed=ownSnapshots[id(w)].speed;
          if(!walk || walk<0 || speed<=0 || budget+income*walk/speed<price)return null;
        }
        openingPlan.houseBuilder=id(w);
        usedWorkers[id(w)]=true;
        if(budget<price && dist(pos(w),planned)>2)move(w,{x:x+1,y:y+1});
      }
      const visible=[[x,y],[x+size-1,y],[x,y+size-1],[x+size-1,y+size-1]].every(([cx,cy])=>scope.canSeeField(cx,cy));
      if(!visible){
        const distance=dist(pos(w),planned);
        let survey=openingPlan.survey;
        if(!survey || survey.type!==type || survey.worker!==id(w) || distance<survey.distance-1)
          survey=openingPlan.survey={type,worker:id(w),distance,since:now};
        if(now-survey.since<12){
          usedWorkers[id(w)]=true;
          move(w,{x:x+1,y:y+1});
          return null;
        }
      } else if(scope.canBuildAt(x,y,type.toLowerCase())){
        delete openingPlan.survey;
        return {x,y,worker:w};
      }
      if(firstHouse)delete openingPlan.houseBuilder;
      abandonOpeningSite(openingPlan,type);
      if(type==='Castle' && openingPlan.castle)return null;
    }
  }
  let anchors = bases.length ? bases.map(b => ({x:b.x,y:b.y})) : [home];
  if (base) anchors=[base];
  const recoveringWorkshop=type==='Workshop' && S.workshopRetry;
  if(recoveringWorkshop) anchors=[home];
  if (type==='Watchtower' && base && base.mine) {
    const mine=pos(base.mine);
    const length=Math.max(1,dist(base,mine)),bias=S.is2Den && base.id===S.naturalId ? 1.5/length : 0;
    anchors=[{x:(base.x+mine.x)/2+bias*(mine.x-base.x),y:(base.y+mine.y)/2+bias*(mine.y-base.y)}];
  }
  if(type!=='Castle'&&anchors.length>1) {
    const offset=Math.floor(now/8)%anchors.length;
    anchors=anchors.slice(offset).concat(anchors.slice(0,offset));
  }
  if (type==='Castle') {
    anchors = expansionMines.filter(m => (expansionMission || surveySafe(m)) && (!postOpening || !lowMine(m)) && S.surveyedMines[id(m)]?.available && now-S.surveyedMines[id(m)].time<75 && !bases.some(b => dist(b,pos(m))<14) &&
      !memory.some(e => buildingDeniesMine(e,pos(m)) || (!expansionMission && !e.building && dist(e,pos(m))<10))).map(m => ({...pos(m),mine:id(m)}));
    anchors.sort((a,b) => dist(a,home)-dist(b,home) || a.mine-b.mine);
    if(expansionMission) anchors=anchors.filter(a=>a.mine===expansionMission.mine);
    if(anchors.length>1) {
      const offset=Math.floor(now/8)%anchors.length;
      anchors=anchors.slice(offset).concat(anchors.slice(0,offset));
    }
  }
  let attempts=0, hostileFootprint=false;
  search: for (const a of anchors) {
    const expansionProduction=type!=='Castle' && bases.length>=3 && bases.some(b=>b.finished && b.id!==S.startingCastleId && dist(a,b)<1 &&
        !b.threats.some(e=>e.damage>0 && now-e.seen<12 && dist(e,b)<17));
    const secondCastle=type==='Castle'&&bases.length===1;
    const towardHome=secondCastle?Math.atan2(home.y-a.y,home.x-a.x):0;
    // Ring enumeration varies after failed orders, with a strict placement work budget.
    for (let j=0;j<160;j++) {
      if (++attempts>C.placementBudget) break search;
      const k=(j+S.spotTry)%160, ring=type==='Castle' ? 9+Math.floor(k/32) :
        type==='Watchtower' ? 3+Math.floor(k/20) : 6+Math.floor(k/20)*2;
      const n=type==='Castle'?32:20,index=k%n;
      const offset=secondCastle?Math.ceil(index/2)*(index%2?1:-1):index;
      const angle=towardHome+offset*Math.PI*2/n;
      const p={x:Math.round(a.x+Math.cos(angle)*ring-size/2),y:Math.round(a.y+Math.sin(angle)*ring-size/2)};
      // Expansion Castles and the initial three wall foundations have their own sites.
      if(type!=='Castle' && openingPlan?.wall?.pocket && done('Castle').length<3 && !expansionProduction){
        const last=size-1;
        if(![[0,0],[last,0],[0,last],[last,last]].every(([dx,dy])=>
          shelteredByOpeningWall({x:p.x+dx-.5,y:p.y+dy-.5},openingPlan.wall)))continue;
      }
      if(recoveringWorkshop && dist(p,S.workshopRetry)<size)continue;
      if(recoveringWorkshop || (type==='House' && base) || rushBuilding){
        const center={x:p.x-1+size/2,y:p.y-1+size/2};
        if(rushBuilding && dist(center,home)>12)continue;
        if(memory.some(e=>e.damage>0 && !e.lastPositionCleared && (e.building || now-e.seen<12) && dist(e,center)<Math.max(9,e.range+3)))continue;
        const mine=bases.find(b=>b.id===S.startingCastleId)?.mine;
        if(mine && dist(center,pos(mine))+dist(center,home)<dist(home,pos(mine))+size+1)continue;
      }
      if(secondCastle&&bases[0].mine) {
        const center={x:p.x-1+size/2,y:p.y-1+size/2};
        if(dist(center,pos(bases[0].mine))<=dist(center,a)) continue;
      }
      if (type==='Watchtower' && base && base.mine) {
        const mine=pos(base.mine), dx=mine.x-base.x,dy=mine.y-base.y;
        // Keep the mine entrances and the full width of the hauling lane clear.
        if(S.is2Den && base.id===S.naturalId){
          const center={x:p.x-1+size/2,y:p.y-1+size/2};
          if(dist(center,mine)<4.4)continue;
          let blocksLane=false;
          for(let x=p.x;x<p.x+size;x++)for(let y=p.y;y<p.y+size;y++){
            const along=Math.max(0,Math.min(1,((x-.5-base.x)*dx+(y-.5-base.y)*dy)/(dx*dx+dy*dy||1)));
            if(Math.hypot(x-.5-base.x-along*dx,y-.5-base.y-along*dy)<1.7)blocksLane=true;
          }
          if(blocksLane)continue;
        }
        const t=Math.max(0,Math.min(1,((p.x+size/2-base.x)*dx+(p.y+size/2-base.y)*dy)/Math.max(1,dx*dx+dy*dy)));
        if(dist({x:p.x+size/2,y:p.y+size/2},{x:base.x+t*dx,y:base.y+t*dy})<2.5) continue;
      }
      if (p.x<2||p.y<2||p.x+size>=scope.getMapWidth()||p.y+size>=scope.getMapHeight()) continue;
      // Keep each expansion on its gold mine's level.
      if(type==='Castle' && scope.getHeightLevel(p.x-1+size/2,p.y-1+size/2)!==scope.getHeightLevel(a.x,a.y)) continue;
      if (!scope.canSeeField(p.x,p.y) || !scope.canSeeField(p.x+size-1,p.y+size-1) ||
          (type==='Castle' && (!scope.canSeeField(p.x+size-1,p.y)||!scope.canSeeField(p.x,p.y+size-1)))) {
        if(type==='Castle' && expansionMission && !crowdsRamp(p.x,p.y,size)){
          const corners=[[p.x,p.y],[p.x+size-1,p.y],[p.x,p.y+size-1],[p.x+size-1,p.y+size-1]];
          if(corners.every(([x,y])=>!scope.canSeeField(x,y) || scope.getHeightLevel(x,y)===scope.getHeightLevel(a.x,a.y))){
            const q={x:p.x-1+size/2,y:p.y-1+size/2};
            foggedPads.set(q.x+','+q.y,q);
          }
        }
        if(type==='Castle' && (secondCastle || S.commander?.objective==='expand') && !castleSurvey && S.surveyMine===a.x+','+a.y && !crowdsRamp(p.x,p.y,size) &&
           !(S.surveySkip?.until>now && S.surveySkip.x===p.x && S.surveySkip.y===p.y)) {
          castleSurvey={x:p.x,y:p.y,mine:S.surveyMine,size};
        }
        continue;
      }
      if (Object.values(S.pending).some(q => dist(p,q)<size+3)) continue;
      // Leave traversable production exits instead of eventually walling the army in.
      if (!scope.canBuildAt(p.x,p.y,type.toLowerCase())) {
        if (secondCastle && S.openingMine?.x===a.x && S.openingMine.y===a.y &&
            enemyBuildings.some(b=>{
              const q=b.getBuildPosition(), n=b.getFieldValue('size');
              return q.x<p.x+size && p.x<q.x+n && q.y<p.y+size && p.y<q.y+n;
            })) hostileFootprint=true;
        continue;
      }
      if (crowdsRamp(p.x,p.y,size)) continue;
      if(!compactPlacement(p,size,type))continue;
      const w=type==='Castle' && expansionMission ? missionBuilder : builderNear(p,type==='Castle');
      if (!w) return null;
      // The engine only pushes idle blockers. Miners crossing a House site can
      // keep its builder waiting even after it reaches the footprint.
      if(observations.some(u=>!u.building && u.id!==id(w) && (u.type!=='Worker'||type==='House') &&
        onFootprint(u,p,size) && !(type==='Castle' && S.commander?.objective==='expand' && canClearSite(u)))) continue;
      const edgePoint=reachableFrom(w,p.x-1,p.y-1);
      if (!edgePoint || dist(edgePoint,p)>4 || !scope.isReachable(Math.ceil(w.getX()),Math.ceil(w.getY()),edgePoint.x,edgePoint.y)) continue;
      if (type==='Castle') {
        const mineEdge=reachableFrom(w,a.x-3,a.y);
        if (!mineEdge || dist(mineEdge,a)>5 || scope.getGroundDistance(edgePoint.x,edgePoint.y,mineEdge.x,mineEdge.y)>18) continue;
      }
      // Check the final viable candidate, after cheap exits. Planned wall pads
      // have their own connectivity test and return before this search.
      if(!keepsPassage(p,type.toLowerCase()))continue;
      return {...p,worker:w};
    }
  }
  if (hostileFootprint) S.blockedNaturalFootprint=true;
  return null;
}
let castleFight=null;
function castleSiteWolf(site){
  const size=scope.getTypeFieldValue('castle','size');
  return visible.find(e=>e.type==='Wolf' && Math.hypot(
    Math.max(site.x-1-e.x,0,e.x-(site.x-1+size)),
    Math.max(site.y-1-e.y,0,e.y-(site.y-1+size)))<e.radius);
}
let productionFinished=false, secondBarracksRequested=false;

function ensure(type,count,base) {
  if(type==='Watchtower')return;
  if(type==='Castle' && safeBases.filter(b=>b.finished && b.mine).length>=miningGoal)return true;
  if(type==='Castle' && count===3 && expansionMission?.archerSurvey && !expansionMission.covered)return false;
  if (typed(type).length>=count || S.pending[type]) return true;
  if(type!=='House' && lightWolfWall && naturalFoundation) return false;
  if(type==='Barracks' && typed('Barracks').length===1){
    if(!productionFinished){
      secondBarracksRequested=true;
      return false;
    }
    // Keep the next Archer funded after filling this update's production queues.
    if(budget-reserved<cost('Barracks')+cost('Archer'))return false;
  }
  if ((type==='Barracks'||type==='Workshop')&&!done('House').length) { blocking='waiting for finished House'; return false; }
  const site=placement(type,base);
  if (!site) { blocking='no visible safe reachable site / builder for '+type; return false; }
  if(type==='Castle') S.viableExpansion={x:site.x+1.5,y:site.y+1.5,time:now};
  const price=cost(type);
  if(type==='Castle' && count===2 && site.worker===missionBuilder){
    const wolf=castleSiteWolf(site);
    if(wolf){
      reserved=Math.max(reserved,price);
      blocking='Wolf on Castle site';
      const bow=army.find(u=>u.getTypeName()==='Archer' && P.edge(ownSnapshots[id(u)],wolf)<=ownSnapshots[id(u)].range);
      if(bow && P.edge(ownSnapshots[id(site.worker)],wolf)<=2)
        castleFight={worker:site.worker,bow,target:enemyWrappers.find(u=>id(u)===wolf.id)};
      return false;
    }
  }
  if (budget-(type==='Castle'?0:castleReserve)<price) { reserved=Math.max(reserved,price); blocking='saving '+price+' gold for '+type; return false; }
  scope.order('Build '+type,[site.worker],site);
  if (id(site.worker)===S.scoutId) { S.scoutId=null; S.nextScout=now+C.scoutFrequency; }
  S.pending[type]={x:site.x,y:site.y,worker:id(site.worker),time:now};
  if(type==='House' && base===home) S.pending.House.fallbackHouse=true;
  if(type==='Castle') castleReserve=0;
  purchases.push(type);
  usedWorkers[id(site.worker)]=true; budget-=price; return true;
}

// Build a defensive firing position while there is still an army to cover its builder.
const raided=bases.filter(b=>b.finished && b.threats.filter(e=>e.seen===now&&!e.building&&e.type!=='Worker'&&dist(e,b)<16).length>=2)
  .sort((a,b)=>b.threat-a.threat||a.id-b.id)[0];
// Keep the construction screen in contact while the Wolves are occupied.
// Reserve its orders before the asset planner can send it to a meeting point.
const castleScreeners=new Set();
// Reserve one Worker for a paid tower. Release a threatened builder to defence,
// and pick the next Worker by travel time and health while the screen fights.
for(const tower of typed('Watchtower').filter(b=>b.isUnderConstruction() && isTwoDenTower(b))){
  const key=id(tower),site=pos(tower);
  const miningNatural=bases.find(b=>b.id===S.naturalId && b.finished);
  const raiding=visible.filter(e=>e.type==='Wolf' && dist(site,e)<16);
  const committed=w=>miningNatural && raiding.length && dist(pos(w),miningNatural)<13 &&
    raiding.some(e=>dist(pos(w),e)<7);
  S.investments[key].twoDenTower=true;
  const assigned=workers.filter(w=>w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===key && !usedWorkers[id(w)]);
  const current=assigned.sort((a,b)=>dist(pos(a),site)-dist(pos(b),site)||byId(a,b))[0];
  if(current){
    const a=ownSnapshots[id(current)];
    if(!committed(current) && !visible.some(e=>e.targetId===a.id && e.damage>0 && P.edge(e,a)<=e.range+1 && a.hp<.4*a.maxHP))
      usedWorkers[a.id]=true;
    const pressured=visible.some(e=>e.damage>0 && e.targetId===a.id && P.edge(e,a)<=e.range+2);
    if(assigned.length>=2 || (!pressured && now-S.investments[key].lastProgress<C.stalledBuildSeconds))continue;
  }
  delete S.repairs[key];
  let best=null,score=Infinity;
  for(const w of workers){
    const wid=id(w),a=ownSnapshots[wid];
    if(!['Mine','Stop'].includes(w.getCurrentOrderName()) || committed(w) || wid===S.expansionMission?.builder || recovering[wid]!==undefined || S.mineralScreens?.[wid] ||
       (S.naturalCrew?.workers.includes(wid) || w.getCurrentOrderName()==='Attack') &&
       visible.some(e=>e.type==='Wolf' && dist(a,e)<7) ||
       !builderNear(site,false,[w]) || visible.some(e=>e.damage>0 && e.targetId===wid && P.edge(e,a)<e.range+2))continue;
    const edge=reachableFrom(w,site.x,site.y);
    if(!edge || dist(edge,site)>3)continue;
    const travel=scope.getGroundDistance(w.getX(),w.getY(),edge.x,edge.y);
    const rank=travel+(1-a.hp/a.maxHP)*18;
    if(rank<score){best=w;score=rank;}
  }
  // Let the current builder keep hammering while relief approaches.
  if(!best)continue;
  order('Repair',[best],{unit:tower},1);
  S.repairs[key]={worker:id(best),time:now};
  usedWorkers[id(best)]=true;
}
function coverFoundation(w,contact) {
  const wid=id(w);
  if(recovering[wid] || S.evacuatingWorkers?.[wid]===now ||
    Object.values(S.repairs).some(r=>r.worker===wid) ||
    /^Build |^Repair$/.test(w.getCurrentOrderName()||'')) return;
  if(contactMine(w))return;
  if(w.getCurrentOrderName()==="Mine" && dist(pos(w),contact)>3 && !visible.some(e=>e.type==="Wolf" && ownSnapshots[e.targetId] && P.edge(e,ownSnapshots[e.targetId])<=e.range+1.5))return;
  if(screenArchers(w,contact).length) order('Attack',[w],{unit:enemyWrappers.find(e=>id(e)===contact.id)},1);
  else if(w.getCurrentOrderName()!=='AMove' || !S.naturalCrew.covering?.includes(wid)) move(w,contact,'AMove');
  castleScreeners.add(wid);
  usedWorkers[wid]=true;
}
const nearbyWolves=naturalFoundation ? visible.filter(e=>e.type==='Wolf' && dist(e,naturalFoundation)<9) : [];
// Only the production detector can unlock a larger Worker screen.
const naturalSiteForGuard=naturalFoundation || naturalAnchor;
const wallCover=openingPlan?.wall?.cover;
const wolfOpening=!postOpening && bases.length<=2;
S.packDefense=wolfOpening && S.beastContact;
const earlyWall=wolfOpening && naturalSiteForGuard && !S.is2Den && wallCover?.length && screenBows.length;
const wallThreats=wolfOpening ? visible.filter(e=>e.damage>0 && (ownSnapshots[e.targetId] ||
  bases.some(b=>dist(e,b)<C.threatRadius))) : [];
const nearbyPack=wallThreats.filter(e=>e.type==='Wolf');
const wallWolves=nearbyPack.filter(e=>naturalSiteForGuard && dist(e,naturalSiteForGuard)<C.threatRadius);
// Remember each sighting across short trips into fog. A visible Wolf that
// leaves the area no longer contributes to the natural's guard request.
const wolfSightings=S.guardWolfSightings??={};
for(const e of nearbyPack)wolfSightings[e.id]=now;
for(const key of Object.keys(wolfSightings)){
  if(!wolfOpening || now-wolfSightings[key]>12 || (visibleIDs[key] && !nearbyPack.some(e=>e.id===Number(key))))delete wolfSightings[key];
}
const oneWolfGuard=Object.keys(wolfSightings).length>=2;
const lightWolfWall=earlyWall && wallThreats.length===wallWolves.length &&
  (wallWolves.length>0 || now-(S.wallWolfSeen??-Infinity)<(oneWolfGuard?12:8));
// All Wolf-defense routines recruit from the same roster, including on maps
// where the opening planner could not find a wall.
const groupWallDefense=wolfOpening && S.is2Den && !!openingPlan?.wall?.pocket;
const wolfGuardLimit=groupWallDefense ? 0 : S.is2Den ? 4 : Number(oneWolfGuard);
const previousWolfGuards=new Set(S.wolfGuards);
const guardSite=naturalSiteForGuard || home;
S.wolfGuards=wolfOpening && (nearbyPack.length || (!S.is2Den && oneWolfGuard)) ? workers.filter(w=>!buildersAtSite.has(id(w)) &&
  !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && id(w)!==S.scoutId &&
  !Object.values(S.pending).some(p=>p.worker===id(w)) && !Object.values(S.repairs).some(p=>p.worker===id(w)))
  .sort((a,b)=>Number(previousWolfGuards.has(id(b)))-Number(previousWolfGuards.has(id(a))) ||
    dist(pos(a),guardSite)-dist(pos(b),guardSite) || byId(a,b)).slice(0,wolfGuardLimit).map(id) : [];
const canScreenWolf=uid=>!wolfOpening || S.wolfGuards.includes(uid);
if(wolfOpening && S.naturalCrew) S.naturalCrew.workers=S.naturalCrew.workers.filter(canScreenWolf);
if(wolfOpening) for(const wid of Object.keys(committed)) if(!canScreenWolf(Number(wid))) delete committed[wid];
if(lightWolfWall && wallWolves.length) S.wallWolfSeen=now;
if(lightWolfWall) {
  for(const wid of Object.keys(committed)) delete committed[wid];
  delete S.naturalCrew;
}
const attackingCastle=nearbyWolves.find(e=>e.targetId===naturalFoundation.id ||
  (buildersAtSite.has(e.targetId) && id(buildersAtSite.get(e.targetId))===naturalFoundation.id) ||
  (S.naturalCrew?.workers.length && (S.naturalCrew.workers.includes(e.targetId) || ownSnapshots[e.targetId]?.type==='Archer')));
if(attackingCastle && S.naturalCrew) S.naturalCrew.lastContact=now;
const castleContact=attackingCastle || (now-S.naturalCrew?.lastContact<4 && nearbyWolves[0]);
if(castleContact && S.naturalCrew?.castle===naturalFoundation.id) {
  for(const wid of S.naturalCrew.workers) if(byID[wid]) coverFoundation(byID[wid],castleContact);
}
const defence = defendAssets();
const assetGuards = defence.assigned;
S.wallSeats={};
const wall=openingPlan?.wall;
// A pack focusing one Archer can close during its next shot. Reserve the
// retreat until the pack switches targets or the Archer opens firing distance.
delete S.kitingToCover;
if(wolfOpening && wall && !S.launched){
  for(const bow of screenBows){
    const a=ownSnapshots[id(bow)];
    if(a.id===S.returningScout || dist(a,wall.pocket)>18)continue;
    const chasing=nearbyPack.filter(e=>e.targetId===a.id && P.edge(e,a)<a.range);
    if(chasing.length<2 || !chasing.some(e=>P.edge(e,a)<3))continue;
    const guards=workers.filter(w=>S.wolfGuards.includes(id(w)) || buildersAtSite.has(id(w)))
      .filter(w=>dist(pos(w),wall.pocket)<9 && w.getCurrentHP()>w.getEffectiveValue('hp')*.4);
    const allies=guards.concat(screenBows.filter(b=>b!==bow && dist(pos(b),wall.pocket)<10));
    let best=null,score=-Infinity;
    for(let i=0;i<12;i++){
      const angle=i*Math.PI/6,q={x:Math.round(a.x+4*Math.cos(angle)),y:Math.round(a.y+4*Math.sin(angle))};
      if(!scope.positionIsPathable(q.x,q.y))continue;
      const walk=scope.getGroundDistance(Math.ceil(a.x),Math.ceil(a.y),q.x,q.y);
      if(walk<=0 || walk>5.5)continue;
      const clearance=Math.min(...nearbyPack.map(e=>dist(q,e)));
      const support=Math.min(dist(q,wall.pocket)+2,...allies.map(u=>dist(q,pos(u))));
      const value=Math.min(7,clearance)-.8*support-.35*dist(q,home);
      if(value>score){score=value;best=q;}
    }
    if(best){
      (S.kitingToCover??={})[a.id]=true;
      scope.order('Move',[bow],best);
    }
  }
}
const openingBows=S.openingBows??=[];
for(const u of army)if(openingBows.length<2 && u.getTypeName()==='Archer' && u.getOrigin()==='trained' && !openingBows.includes(id(u)))openingBows.push(id(u));
const atPad=type=>wall && typed(type).find(b=>{const q=b.getBuildPosition();return q.x===wall[type].x && q.y===wall[type].y;});
const wallBarracks=atPad('Barracks'),wallCastle=atPad('Castle'),wallHouse=atPad('House');
const nearWall=wall ? visible.filter(e=>e.damage>0 && dist(e,wall.pocket)<20) : [];
if(nearWall.some(e=>e.type==='Wolf'))S.lastWallWolf=now;
const wallWindow=!S.launched && (S.lastWallWolf===undefined ? now<200 : now-S.lastWallWolf<18) && now<360;
const wallReady=wallWindow && wallBarracks && !wallBarracks.isUnderConstruction() && wallHouse &&
  (wallCastle || (!openingPlan.completed.Castle && !nearWall.length)) && !nearWall.some(e=>e.type!=='Wolf');
// Only take short approaches. If a Wolf can reach the seat or intercept the
// approach, return the Archer to the regular defence and retreat controllers.
function screenedFromWolf(point,foe){
  const length=dist(point,foe);
  if(length<2)return false;
  return workers.some(w=>{
    const p=pos(w),t=((p.x-point.x)*(foe.x-point.x)+(p.y-point.y)*(foe.y-point.y))/(length*length);
    return t>0 && t<1 && Math.hypot(p.x-point.x-t*(foe.x-point.x),p.y-point.y-t*(foe.y-point.y))<1.25;
  });
}
function safeWallStep(from,to,threats=nearWall){
  if(!scope.positionIsPathable(Math.ceil(to.x),Math.ceil(to.y)))return false;
  const length=dist(from,to);
  if(length>10 || !scope.isReachable(Math.ceil(from.x),Math.ceil(from.y),Math.ceil(to.x),Math.ceil(to.y)))return false;
  const route=scope.getGroundDistance(from.x,from.y,to.x,to.y);
  if(length>1 && (route<=0 || route>length+2.1))return false;
  for(const e of threats){
    const along=Math.max(0,Math.min(1,((e.x-from.x)*(to.x-from.x)+(e.y-from.y)*(to.y-from.y))/Math.max(.01,length*length)));
    const q={x:from.x+along*(to.x-from.x),y:from.y+along*(to.y-from.y)};
    if(dist(e,q)<3.1 && scope.getGroundDistance(e.x,e.y,q.x,q.y)<3.5 &&
       !(length<.9 && screenedFromWolf(from,e)))return false;
    // Do not take a path around a building into a Wolf hidden by the straight-line test.
    if(length>1 && route>length+.8 && dist(e,from)+dist(e,to)<route+4)return false;
  }
  return true;
}
// Reserve the next few tiles of each approaching Worker's actual path. Paths
// are stored destination-first and can turn around the Barracks or Castle.
function incomingWorkerLanes(anchors){
  const lanes=[];
  for(const w of workers){
    const path=w.getValue('path');
    let from=pos(w),remaining=6;
    if(!path?.length || !anchors.some(anchor=>dist(from,anchor)<=20))continue;
    for(let i=path.length-1;i>=0 && remaining>0;i--){
      const dx=path[i].px-from.x,dy=path[i].py-from.y,length=Math.hypot(dx,dy);
      if(!length)continue;
      const fraction=Math.min(1,remaining/length);
      lanes.push({from,dx:dx*fraction,dy:dy*fraction,clearance:w.getFieldValue('radius')+.35});
      from={x:path[i].px,y:path[i].py};remaining-=length;
    }
  }
  return lanes;
}
const buildingIds=new Set(buildings.map(id));
const buildingAttackers=visible.filter(e=>e.type==='Wolf' && buildingIds.has(e.targetId));
const laneAnchors=wallReady || lightWolfWall ? [wall.pocket,...buildingAttackers] : buildingAttackers;
const workerLanes=laneAnchors.length ? incomingWorkerLanes(laneAnchors) : [];
function blocksWorkerLane(point,radius){
  return workerLanes.some(({from,dx,dy,clearance})=>{
    const t=Math.max(0,Math.min(1,((point.x-from.x)*dx+(point.y-from.y)*dy)/(dx*dx+dy*dy)));
    return Math.hypot(point.x-from.x-t*dx,point.y-from.y-t*dy)<radius+clearance;
  });
}
if(lightWolfWall) {
  function postUnit(u,point) {
    S.wallSeats[id(u)]=point;
    if(dist(pos(u),point)>.85) combatOrder('Move',[u],point);
    else if(u.getCurrentOrderName()!=='Hold Position') combatOrder('Hold Position',[u]);
  }
  const posts=wallCover.filter(q=>scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y)));
  const seat=wall.pocket;
  const extraBuilder=naturalFoundation && workers.some(w=>
    /^Build |^Repair$/.test(w.getCurrentOrderName()||'') && w.getValue('targetUnit')?.id!==naturalFoundation.id);
  const needGuard=wolfGuardLimit===1 && !extraBuilder;
  const eligible=w=>canScreenWolf(id(w)) && !usedWorkers[id(w)] && !buildersAtSite.has(id(w)) &&
    !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && id(w)!==S.scoutId &&
    !Object.values(S.pending).some(p=>p.worker===id(w)) && !Object.values(S.repairs).some(p=>p.worker===id(w));
  const prior=byID[S.wallGuard];
  const guard=needGuard && (prior && eligible(prior) ? prior :
    builderNear(seat,false,workers.filter(w=>eligible(w) && w.getCurrentOrderName()==='Mine')));
  if(guard) {
    S.wallGuard=id(guard);
    usedWorkers[id(guard)]=true;
    const builder=naturalFoundation && [...buildersAtSite].find(([,site])=>id(site)===naturalFoundation.id);
    const anchor=builder ? ownSnapshots[builder[0]] : seat;
    const post=posts.filter(q=>dist(q,seat)>=1 && !blocksWorkerLane(q,ownSnapshots[id(guard)].radius))
      .sort((a,b)=>dist(a,anchor)-dist(b,anchor))[0] || wall.pocket;
    const a=ownSnapshots[id(guard)];
    // Meet a Wolf entering the defended pocket, including one chasing past
    // the guard. Let the engine acquire and switch targets during the move.
    const intruder=wallWolves.filter(e=>dist(e,post)<=6 &&
      (dist(e,post)<3.5 || screenBows.some(b=>dist(pos(b),e)<5.8)))
      .sort((l,r)=>dist(a,l)-dist(a,r)||l.id-r.id)[0];
    if(intruder && dist(a,post)<=7){
      S.wallSeats[a.id]=post;
      if(guard.getCurrentOrderName()!=='AMove' || !a.targetId)
        combatOrder('AMove',[guard],{x:intruder.x,y:intruder.y});
    } else postUnit(guard,post);
  } else delete S.wallGuard;
} else delete S.wallGuard;
for(const u of army){
  if(S.wallSeats[id(u)])continue;
  if(mainRaiderGuards.has(id(u)))continue;
  if(forwardMembers.has(id(u)) || u.getTypeName()!=='Archer')continue;
  const uid=id(u),bow=ownSnapshots[uid];
  const p=pos(u),occupied=Object.values(S.wallSeats);
  const attacker=buildingAttackers.filter(e=>P.edge(bow,e)<=bow.range+10)
    .sort((a,b)=>a.hp-b.hp || dist(p,a)-dist(p,b) || a.id-b.id)[0];
  if(attacker){
    const range=bow.range+bow.radius+attacker.radius;
    if(dist(p,attacker)<=range){
      S.wallSeats[uid]=p;
      delete S.orders[uid];
      if(u.getCurrentOrderName()!=='Attack' || bow.targetId!==attacker.id)
        combatOrder('Attack',[u],{unit:enemyWrappers.find(e=>id(e)===attacker.id)});
      continue;
    }
    // Look just inside bow range for a short, safe firing approach.
    const posts=[];
    for(let x=Math.ceil(attacker.x-range);x<=attacker.x+range;x++){
      for(let y=Math.ceil(attacker.y-range);y<=attacker.y+range;y++){
        const q={x,y},distance=dist(q,attacker);
        if(distance>range-.2 || distance<range-1.7 || blocksWorkerLane(q,bow.radius) ||
          occupied.some(other=>dist(other,q)<1.1))continue;
        posts.push(q);
      }
    }
    posts.sort((a,b)=>dist(p,a)-dist(p,b) || a.x-b.x || a.y-b.y);
    const threats=visible.filter(e=>e.damage>0 && dist(p,e)<20);
    const post=posts.find(q=>safeWallStep(p,q,threats));
    if(post){
      S.wallSeats[uid]=post;
      delete S.orders[uid];
      combatOrder('Move',[u],post);
      continue;
    }
  }
  if(!(lightWolfWall && screenBows.includes(u)) && !(wallReady && openingBows.includes(uid)))continue;
  // Prefer the protected side of the active Worker fight. Retain a firing
  // position while it still has a screen, including between volleys.
  let seats=wall.cover;
  const wolf=nearWall.filter(e=>e.type==='Wolf').sort((a,b)=>dist(p,a)-dist(p,b)||a.id-b.id)[0];
  if(wolf && dist(p,wolf)<12){
    const score=q=>(screenedFromWolf(q,wolf)?-4:0)+(dist(p,q)<.85?-1.5:0)+Math.abs(dist(q,wolf)-4.7)*.45;
    seats=seats.slice().sort((a,b)=>score(a)-score(b));
  }
  // When Workers make contact at the crossing, cover their actual target.
  // Stay behind the screen and stop moving as soon as the shot is available.
  const fight=nearWall.filter(e=>e.type==='Wolf' && workers.some(w=>dist(pos(w),e)<2.8) &&
    dist(e,wall.pocket)<15).sort((a,b)=>dist(p,a)-dist(p,b)||a.id-b.id)[0];
  if(fight){
    const range=ownSnapshots[uid].range+ownSnapshots[uid].radius+fight.radius;
    const support=[p,...seats];
    for(const w of workers){
      const front=pos(w),length=dist(front,fight);
      if(length<.2 || length>3)continue;
      const dx=(front.x-fight.x)/length,dy=(front.y-fight.y)/length;
      for(const offset of [0,1.25,-1.25]){
        support.push({x:Math.floor(fight.x+dx*(range-.7)-dy*offset)+.5,
          y:Math.floor(fight.y+dy*(range-.7)+dx*offset)+.5});
      }
    }
    const usable=support.filter(q=>dist(q,fight)<=range-.1 && dist(q,fight)>2.5 && screenedFromWolf(q,fight));
    usable.sort((a,b)=>dist(p,a)-dist(p,b));
    seats=usable.concat(seats);
  }
  const radius=ownSnapshots[uid].radius;
  const seat=seats.find(q=>!blocksWorkerLane(q,radius) &&
    (dist(p,q)>.85 || !blocksWorkerLane(p,radius)) &&
    occupied.every(other=>dist(other,q)>=1.1) && safeWallStep(p,q));
  if(!seat)continue;
  S.wallSeats[uid]=seat;
  delete S.orders[uid];
  if(dist(p,seat)>.85)combatOrder('Move',[u],seat);
  else if(u.getCurrentOrderName()!=='Hold Position')combatOrder('Hold Position',[u]);
}
if (assetGuards.has(S.scoutId) || defence.managedWorkers.has(S.scoutId)) S.scoutId=null;

function planMechWolfResponse(){
  const wolfNatural=S.is2Den && bases.find(b=>b.id===S.naturalId);
  const wolfDefense=wolfNatural && (S.phase<=2 || now-S.wolfOpenings[S.is2Den.owner].lastContact<45);
  const needWolfBarracks=wolfDefense && typed('Barracks').length<2;
  const wolfTowerNeeded=wolfDefense && !typed('Watchtower').some(b=>dist(pos(b),wolfNatural)<14);
  return {wolfNatural,wolfDefense,needWolfBarracks,wolfTowerNeeded};
}

// Completed milestones unlock later phases, while current target counts repair losses.
const phaseNames=['first Barracks','second base','Workshop + second Barracks','third base','three-base production','main attack','mining expansions'];
let advance=false;
if(S.phase<4) advance=opening.phaseComplete();
if(S.phase>=4 && done('Castle').length>=3 && workers.length>=3*C.workersPerMine) S.filledThreeBases=true;
// Once truly capped, staffing up for extra production may require combat losses.
if (S.phase===4) advance=done('Barracks').length>=C.threeBaseBarracks ||
  (supply>=cap && done('Castle').length>=3);
if (S.phase===5) advance=S.firstAttackAt!==undefined || needMiningBase;
if (advance) {
  S.phase++;
  S.phaseHistory.push({phase:S.phase,time:now});
  if(S.phase===4) opening=regularOpening();
}
const targets=opening.buildingTargets();
if(coverThird)targets.Castle=2;
if(done('Castle').length>=4 && typed('Forge').length>=2) targets.Barracks=C.fourBaseBarracks;
if(S.shipThreshold===4&&S.filledThreeBases){
  targets.Barracks=Math.max(targets.Barracks,done('Castle').length>=4?8:5);
  if(S.liftReady&&done('Barracks').length>=4&&workers.length>=32&&budget>300)
    targets.Workshop=2;
}
const openingCastle=bases.find(b=>!b.finished && bases.length===2 && S.phase===1);
if(openingCastle) S.naturalId=openingCastle.id;
if(S.naturalId && !byID[S.naturalId]) {
  if(bases.length===1) S.retakeNatural=true;
  delete S.naturalId; delete S.naturalHold;
}
if(done('Castle').length>=2) S.retakeNatural=false;
const preparingThird=opening.preparingSiege() && !expansionMission?.covered;
if(visible.some(e=>e.type==='Dragon'||e.type==='Dragons Lair'))S.dragonsSeen=now;
// A large three-base economy can afford insurance when a beast opening
// has gone quiet without showing an infantry transition.
const surplusAir=now-S.birdPatrol?.ordered>=60 && bases.length===2 && !S.pending.Castle && supply>=70 && budget>=cost('Castle')*2 &&
  S.beastContact && !S.sawBarracks && !S.liftPlan && !S.dragonsSeen && !emergency && !raided;
if(surplusAir)S.airInsurance=now+60;
const uncertainSky=S.beastContact && !S.liftPlan && !S.sawBarracks && !S.dragonsSeen &&
  done('Castle').length>=3 && now>=600 && supply>=90 &&
  !memory.some(e=>e.type==='Archer'||e.type==='Soldier') &&
  !visible.some(e=>!e.building && !e.flying && e.damage>0 && e.type!=='Worker');
if(uncertainSky)S.airInsurance=now+45;
const dragonPressure=(!S.dragonsSeen && now<S.airInsurance) || now-S.dragonsSeen<=120 ||
  (now-S.dragonsSeen<=240 && own.filter(u=>u.getTypeId()==='ballista').length<8);
const airPressure=dragonPressure||memory.some(e=>now-e.seen<=120 &&
  (e.flying || ['Mill','Dragons Lair'].includes(e.type)));
if(dragonPressure && done('Castle').length>=3)targets.Workshop=Math.max(3,targets.Workshop);
const skyThreat=dragonPressure && own.filter(u=>u.getTypeId()==='ballista').length<10;
if(skyThreat)targets.Workshop=Math.max(3,targets.Workshop);
const saveFirstCat=airPressure && preparingThird && !emergency && army.filter(u=>u.getTypeName()==='Archer').length>=C.archersPerCatapult;
const castleHousing=typed('Castle').filter(b=>b.isUnderConstruction() &&
  b.getValue('buildTicksLeft')<=scope.getTypeFieldValue('house','buildTime')).length*scope.getTypeFieldValue('castle','supplyProvided');
const unfinishedHouses=typed('House').filter(b=>b.isUnderConstruction());
const stalledHouse=b=>now-S.investments[id(b)].workedAt>=C.stalledBuildSeconds*2;
const needsHomeHouse=(capacity-supply<=2 && unfinishedHouses.some(stalledHouse) &&
  !unfinishedHouses.some(b=>!stalledHouse(b) || id(b)===S.fallbackHouse)) ||
  (workerRush && !done('House').length && unfinishedHouses.length>0 &&
    unfinishedHouses.every(b=>abandonedHouses.has(id(b))));
const pendingSupply=(needsHomeHouse?0:unfinishedHouses.length*10)+(S.pending.House?10:0)+castleHousing;
// Keep mining while the first surveyor/builder leaves, and prepare transfers as soon
// as the next Castle is paid for. A Castle takes two worker training cycles to finish.
const incomingMines=bases.filter(b=>coveredCastle(b.id) && !b.finished&&b.mine&&!S.investments[b.id]?.waitingForDefense).length;
const surveyWorker=S.phase===1 && bases.length===1 && !emergency?1:0;
// Remember the preferred mine before a hostile building removes it from the survey list.
if (S.phase===1 && bases.length===1 && !S.proxyOpening) {
  if (!S.openingMine) {
    const scout=builderNear(home,true);
    if (scout) {
      const points=expansionMines.filter(m=>mineAvailable(m) && dist(pos(m),home)>=14).map(pos)
        .sort(compareHomeDistance).slice(0,6);
      const costs=mineRouteCosts(scout,points);
      const rank=p=>costs[p.x+','+p.y]??Infinity;
      S.openingMine=points.filter(p=>Number.isFinite(rank(p)))
        .sort((a,b)=>rank(a)-rank(b)||a.x-b.x||a.y-b.y)[0];
    }
  }
  const denied=S.openingMine && memory.some(e=>buildingDeniesMine(e,S.openingMine));
  const forwardPair=memory.filter(e=>e.type==='Barracks' && dist(e,start)<38).length>=2;
  if (denied || forwardPair || S.blockedNaturalFootprint) S.proxyOpening=true;
}
if (bases.length>1) { S.proxyOpening=false; S.blockedNaturalFootprint=false; }
const holdNatural=coverThird || (S.proxyOpening && army.length<8);
if (S.proxyOpening) targets.Barracks=2;
const firstNatural=opening.firstNatural();
const unpaidNatural=S.pending.Castle && bases.length===1 &&
  byID[S.pending.Castle.worker]?.getCurrentOrderName()!=='Build Castle';
if(unpaidNatural) castleReserve=reserved=cost('Castle');
const savingForFirstNatural=firstNatural && bases.length===1 && (!S.pending.Castle || unpaidNatural);
const workerTarget=savingForFirstNatural?12:Math.min(C.maxWorkers,Math.max(C.workerPriorityFloor,
  now-S.lastRaid<90 && done('Castle').length===2 ? 32 : 0,
  S.phase===3 && bases.length===2 ? C.expansionMinWorkers[2] : 0,
  (safeBases.length+incomingMines)*C.workersPerMine+surveyWorker));
// Cover the next production cycles while a worker travels and builds the House.
const supplyRate=(producer,unit)=>done(producer).length*scope.getTypeFieldValue(unit,'supply')*
  20/Math.max(1,scope.getTypeFieldValue(unit,'buildTime'));
const trainingWorkers=workers.length<workerTarget;
const supplyBuffer=Math.max(3,Math.ceil(C.housingLeadSeconds*(supplyRate('Barracks','archer')+
  supplyRate('Workshop','catapult')+(trainingWorkers?supplyRate('Castle','worker'):0))));
// The second Castle also supplies housing. With room for an Archer and a surveyed
// natural, keep its 350 gold ahead of an early second House.
if(!holdNatural && S.commander?.objective==='expand' && !raided && !emergency && !S.pending.Castle && bases.length<targets.Castle) castleReserve=cost('Castle');
const naturalHousing=firstNatural && done('Castle').length===1 && typed('House').length>=1;
const interruptedHousing=naturalFoundation && capacity<cap && capacity-supply<3 &&
  budget>=cost('House')+cost('Archer') &&
  typed('House').length===done('House').length &&
  memory.some(e=>!e.building && e.damage>0 && now-e.seen<45 && bases.some(b=>dist(e,b)<32));
if(interruptedHousing)ensure('House',typed('House').length+1,home);
if (!typed('House').length || (workerRush && needsHomeHouse) || (!naturalHousing && capacity+pendingSupply<cap && capacity+pendingSupply-supply<supplyBuffer)) ensure('House',typed('House').length+1,needsHomeHouse?home:undefined);
// Two working Barracks can spend every delivery while vision of a Castle footprint
// flickers. Keep the price available during a short, adequately defended survey.
const fundingNatural=C.emergencySecondBarracks && S.phase===1 && typed('Castle').length===1 &&
  !S.pending.Castle && done('Barracks').length>=2 && !emergency &&
  army.filter(u=>u.getTypeName()==='Archer').length>=8 &&
  S.viableExpansion && now-S.viableExpansion.time<55;
if(fundingNatural) reserved=Math.max(reserved,cost('Castle'));
observeRaid(scope,bases,visible,now);
const raidPressure=now-S.lastRaid<130 && now<500;
const proxy=bases.find(b=>b.finished && memory.some(e=>['Barracks','Wolves Den','Watchtower'].includes(e.type)&&dist(e,b)<30));
// Optional experimental response. Only observations from this game may unlock it.
if(C.emergencySecondBarracks && S.phase===1 && now<300 &&
   (proxy || earlyDens || bases.some(b=>visible.filter(e=>!e.building&&e.type!=='Worker'&&e.damage>0&&dist(e,b)<30).length>=2))) {
  if(!S.firstRushReport) S.firstRushReport={time:now,reason:proxy?'forward production or tower':earlyDens?'two early Wolves Dens observed':'combat units near Castle'};
  S.rushDefenseUntil=now+45;
}
const rushBarracks=C.emergencySecondBarracks && S.phase===1 && S.rushDefenseUntil>now &&
  done('Barracks').length===1 && typed('Barracks').length<2 && !S.pending.Barracks;
const exposedNatural=!S.beastContact && bases.length===2 && !postOpening &&
  bases.find(b=>b.id===S.naturalId);
if(exposedNatural && visible.some(e=>e.type==='Soldier' && dist(e,exposedNatural)<26) &&
   !S.pending.Watchtower && !typed('Watchtower').some(b=>dist(pos(b),exposedNatural)<14))
  ensure('Watchtower',typed('Watchtower').length+1,exposedNatural);
const {wolfNatural,wolfDefense,needWolfBarracks,wolfTowerNeeded}=planMechWolfResponse();
const deferWorkshop=needWolfBarracks || wolfTowerNeeded ||
  (!S.beastContact && !skyThreat && !airPressure && now<340 &&
   army.filter(u=>u.getTypeId()==='catapult').length<2);
if(typed('Workshop').length)delete S.workshopRetry;
if(S.workshopRetry && !deferWorkshop && targets.Workshop && !S.pending.Workshop){
  if(!ensure('Workshop',1)) reserved=Math.max(reserved,cost('Workshop'));
}
if(wolfTowerNeeded && !S.pending.Watchtower) ensure('Watchtower',typed('Watchtower').length+1,wolfNatural);
if(needWolfBarracks && (!wolfTowerNeeded || S.pending.Watchtower)) ensure('Barracks',2);
const rebuildingForRetake=S.retakeNatural && done('Barracks').length<2;
if(S.proxyOpening || rushBarracks || rebuildingForRetake) ensure('Barracks',2);
// Siege breaks the forward production and covers a delayed expansion.
if (opening.allowEarlyWorkshop && !deferWorkshop && S.proxyOpening && done('Barracks').length>=2 && army.length>=4 &&
    budget>=cost('Workshop')+cost('Archer')) ensure('Workshop',1);
const exposedExpansion=bases.find(b=>!b.finished && bases.length>2 && b.id!==S.naturalId &&
  b.threats.some(e=>e.seen===now&&!e.building&&e.type!=='Worker') &&
  army.some(u=>dist(pos(u),b)<16));
if(raided) S.raids[raided.id]=now;
const bankedDefense=budget>=cost('Castle')+2*cost('Watchtower') ?
  bases.filter(b=>b.finished&&S.raids[b.id]!==undefined&&now-S.raids[b.id]<90)
    .sort((a,b)=>b.threat-a.threat||a.id-b.id)[0] : null;
const fortify=proxy || exposedExpansion || bankedDefense || (raided && raided.threat>Math.max(45,totalPower*0.5+raided.support) ? raided : null);
const towerTarget=fortify===proxy && proxy?2:fortify===bankedDefense && bankedDefense?3:1;
if(fortify && dist(fortify,start)>14 && done('Barracks').length && budget-reserved>=cost('Watchtower')+cost('Archer')+5*typed('Watchtower').length &&
   typed('Watchtower').filter(b=>dist(pos(b),fortify)<14).length<towerTarget) {
  ensure('Watchtower',typed('Watchtower').length+1,fortify);
}
// Buildings already paid for remain pending and don't reserve their price again.
// Under contact the next Barracks helps only after construction. Let idle production
// spend on defenders first, then add capacity when both purchases fit.
const idleBarracks=done('Barracks').filter(b=>!b.getUnitTypeNameInProductionQueAt(1)).length;
const fundDefenders=S.phase>=4 && typed('Barracks').length<targets.Barracks && !S.pending.Barracks &&
  done('Barracks').length>=2 && idleBarracks>0 &&
  bases.some(b=>b.threats.some(e=>!e.building&&e.type!=='Worker'&&now-e.seen<30)) &&
  budget-reserved<cost('Barracks')+idleBarracks*cost('Archer');
if(emergency) {
  if((S.phase>0&&!typed('Barracks').length) || (S.phase>=2&&(typed('Barracks').length<2||S.filledThreeBases)&&!fundDefenders&&budget>=cost('Barracks')+cost('Archer'))) {
    ensure('Barracks',targets.Barracks);
  }
  blocking='emergency defense';
}

// Economy: persistent jobs with a small rebalance; repairs/builds keep exclusive workers.
// Assign one available Worker per damaged, completed building. Keep its assignment
// while it can repair, so another damaged building cannot repeatedly steal it.
const lastRepairs=S.buildingRepairers || {};
const repairers={};
const deposits=S.repairDeposits ||= {};
const damagedBuildings=buildings.filter(b=>!abandonedHouses.has(id(b)) && !b.isUnderConstruction() &&
  b.getCurrentHP()<b.getEffectiveValue('hp')).sort((a,b)=>
    Number(!!lastRepairs[id(b)])-Number(!!lastRepairs[id(a)]) ||
    a.getCurrentHP()/a.getEffectiveValue('hp')-b.getCurrentHP()/b.getEffectiveValue('hp') || byId(a,b));
for(const building of damagedBuildings){
  if(raidPressure && building.getTypeName()==='Barracks' &&
     visible.some(e=>e.type==='Raider' && dist(e,pos(building))<10))continue;
  // Keep the builder and its screen as the only pull during the Castle build.
  if(lightWolfWall && naturalFoundation) break;
  if(scope.getGold()<=0)break;
  const key=id(building),point=pos(building),previous=byID[lastRepairs[key]];
  const continuing=previous && !usedWorkers[id(previous)] &&
    previous.getCurrentOrderName()==='Repair' && previous.getValue('targetUnit')?.id===key;
  const deposit=deposits[key];
  const finishingDrop=previous && deposit?.worker===id(previous) && !usedWorkers[id(previous)] &&
    now-deposit.start<3;
  let worker=continuing||finishingDrop?previous:null;
  if(!worker){
    const available=workers.filter(w=>id(w)!==S.expansionMission?.builder &&
      !defence.managedWorkers.has(id(w)) && w.getCurrentHP()>0);
    while(available.length){
      const best=builderNear(point,false,available);
      if(!best)break;
      const destination=reachableFrom(best,point.x,point.y);
      if(destination && dist(destination,point)<4){worker=best;break;}
      available.splice(available.indexOf(best),1);
    }
  }
  if(!worker)continue;
  const wid=id(worker),homeDrop=bases.find(b=>b.finished && b.mine && dist(pos(worker),b)<4.5);
  const canDeposit=!continuing && worker.getValue('carriedGoldAmount')>0 && homeDrop &&
    (!deposit || now-deposit.start<3) && building.getCurrentHP()>building.getEffectiveValue('hp')*.75;
  if(canDeposit){
    // The engine takes a loaded miner to the nearest completed Castle before its named mine.
    deposits[key]=deposit||{worker:wid,start:now};
    const mine=byID[S.jobMines[wid]] || homeDrop.mine;
    if(worker.getCurrentOrderName()!=='Mine')order('Mine',[worker],{unit:mine},1);
  }else{
    delete deposits[key];
    if(!continuing)order('Repair',[worker],{unit:building},1);
  }
  usedWorkers[id(worker)]=true;
  repairers[key]=id(worker);
}
for(const [target,wid] of Object.entries(lastRepairs)){
  const w=byID[wid];
  if(w && !usedWorkers[wid] && w.getCurrentOrderName()==='Repair' &&
    w.getValue('targetUnit')?.id===Number(target)){
    const site=bases.find(b=>b.id===S.jobs[wid] && b.finished && b.mine);
    if(site)order('Mine',[w],{unit:site.mine},1);
  }
}
for(const key of Object.keys(deposits))if(!repairers[key])delete deposits[key];
S.buildingRepairers=repairers;

for (const b of safeBases) if (b.mine) {
  const castle=byID[b.id];
  if (S['rally'+b.id]!==id(b.mine)) { scope.order('Moveto',[castle],{unit:b.mine}); S['rally'+b.id]=id(b.mine); }
}
workers.forEach(w => {
  const job=S.jobs[id(w)], b=safeBases.find(b=>b.id===job);
  if (b && (!usedWorkers[id(w)] || wallMineReservations[id(w)]) && !Object.values(S.repairs).some(r=>r.worker===id(w))) b.workers++;
});
const {militia,workerDefense}=defendWorkers(openingCastle);
staffNaturalScreen();
holdArcherScreen();
directGuardArchers(militia);
const crewLast=S.machineRepairWorkers || [];
const crewNext=[];
const workingBases=safeBases.filter(b=>b.finished && b.mine && !b.remote);
const fullCrew=workingBases.length>=3 && workers.length>=24;
if(fullCrew || (workers.length>=8 && scope.getGold()>0)){
  // Before the normal crew unlocks, lend one local miner to a nearby gun.
  const gunIds=fullCrew?null:new Set(scope.factionGame.getUnits({player:scope.getMyPlayerNumber(),type:'Gatling Gun'}).map(id));
  const machines=army.filter(u=>u.getFieldValue('isMechanical') && !u.getEffectiveValue('isFlying') &&
    u.getCurrentHP()<u.getEffectiveValue('hp')*.9 && (fullCrew ? workingBases.some(b=>dist(b,pos(u))<=18) :
      gunIds.has(id(u)) && bases.some(b=>b.finished && b.mine && !b.remote && dist(b,pos(u))<=10)));
  machines.sort((a,b)=>a.getCurrentHP()/a.getEffectiveValue('hp')-b.getCurrentHP()/b.getEffectiveValue('hp') || id(a)-id(b));
  for(const machine of machines.slice(0,fullCrew?2:1)){
    const eligible=workers.filter(w=>!usedWorkers[id(w)] && !militia[id(w)] && id(w)!==S.scoutId &&
      id(w)!==S.expansionMission?.builder && !Object.values(S.pending).some(p=>p.worker===id(w)) &&
      !Object.values(S.repairs).some(p=>p.worker===id(w)) && !/^Build /.test(w.getCurrentOrderName()||'') &&
      (w.getCurrentOrderName()!=='Repair' || crewLast.includes(id(w))) && dist(pos(w),pos(machine))<=(fullCrew?12:5));
    const continuing=w=>!fullCrew && crewLast.includes(id(w)) &&
      w.getCurrentOrderName()==='Repair' && w.getValue('targetUnit')?.id===id(machine);
    const worker=eligible.sort((a,b)=>Number(continuing(b))-Number(continuing(a))||dist(pos(a),pos(machine))-dist(pos(b),pos(machine)) || id(a)-id(b))[0];
    if(!worker)continue;
    usedWorkers[id(worker)]=true;
    crewNext.push(id(worker));
    if(worker.getCurrentOrderName()!=='Repair' || worker.getValue('targetUnit')?.id!==id(machine))order('Repair',[worker],{unit:machine},1);
  }
}
for(const wid of crewLast){
  const worker=byID[wid];
  const base=(fullCrew?workingBases:bases.filter(b=>b.finished && b.mine)).find(b=>b.id===S.jobs[wid]);
  if(worker && base && !usedWorkers[wid] && !militia[wid] && worker.getCurrentOrderName()==='Repair')order('Mine',[worker],{unit:base.mine},1);
}
S.machineRepairWorkers=crewNext;
if(!fullCrew && crewNext.length){
  const dispatch=scope.order;
  scope.order=(name,units,target,shift)=>{
    if(name==='Attack')units=units.filter(u=>!crewNext.includes(id(u)));
    if(units.length)return dispatch(name,units,target,shift);
  };
}
// Rebalance active mines as defence releases Workers. Assigned transfers already
// count at their destination, including miners still travelling there.
for(const site of safeBases) {
  if(site.remote) continue;
  const donors=safeBases.filter(b=>b.id!==site.id && !b.remote && id(b.mine)!==id(site.mine));
  if(donors.length) {
    const health=w=>w.getCurrentHP()/w.getEffectiveValue('hp');
    const miners=workers.filter(w=>w.getCurrentOrderName()==='Mine' && !militia[id(w)] &&
      !usedWorkers[id(w)] && !defence.managedWorkers.has(id(w)) && id(w)!==S.scoutId &&
      !Object.values(S.repairs).some(r=>r.worker===id(w)));
    miners.sort((a,b)=>health(b)-health(a) || dist(pos(a),site)-dist(pos(b),site) || id(a)-id(b));
    while(site.workers<C.workersPerMine) {
      const donor=donors.filter(b=>b.workers>site.workers+1 && miners.some(w=>S.jobs[id(w)]===b.id))
        .sort((a,b)=>b.workers-a.workers || a.id-b.id)[0];
      if(!donor) break;
      const w=miners.find(w=>S.jobs[id(w)]===donor.id);
      order('Mine',[w],{unit:site.mine},4);
      S.jobs[id(w)]=site.id; S.jobMines[id(w)]=id(site.mine);
      donor.workers--; site.workers++;
    }
  }
}
for (const w of workers) {
  if (militia[id(w)]||usedWorkers[id(w)]||Object.values(S.repairs).some(r=>r.worker===id(w))||id(w)===S.scoutId) continue;
  if (/^Build |^Repair$/.test(w.getCurrentOrderName() || '')) continue;
  const danger=visible.filter(e=>e.damage>0&&dist(e,pos(w))<6).sort((a,b)=>dist(a,pos(w))-dist(b,pos(w))||a.id-b.id)[0];
  if (danger && !defence.managedWorkers.has(id(w)) && w.getCurrentHP()<w.getEffectiveValue('hp')*0.65) {
    const retreatMine=safeBases.filter(b=>b.mine).sort((a,b)=>a.threat-b.threat||dist(a,pos(w))-dist(b,pos(w))||a.id-b.id)[0];
    if(retreatMine) {
      order('Mine',[w],{unit:retreatMine.mine},2);
      S.jobs[id(w)]=retreatMine.id; S.jobMines[id(w)]=id(retreatMine.mine); continue;
    }
  }
  // A screen can borrow a Mine order without changing the worker's economic job.
  // goldMine stays the source even while targetUnit points at a drop-off Castle.
  const mining=w.getCurrentOrderName()==='Mine';
  const actualMine=mining?w.getValue('goldMine')?.id:null;
  if(mining && actualMine===S.jobMines[id(w)] && !safeBases.some(b=>b.id===S.jobs[id(w)]) &&
    miningSites.some(b=>b.finished && b.id===S.jobs[id(w)] && b.mine && id(b.mine)===S.jobMines[id(w)])) continue;
  if (!safeBases.length) continue;
  let current=safeBases.find(b=>b.id===S.jobs[id(w)]);
  const vacancies=safeBases.filter(b=>b.workers<C.workersPerMine);
  const pool=vacancies.length && (!current || current.workers>C.workersPerMine) ? vacancies : safeBases;
  const best=pool.slice().sort((a,b)=> (a.workers*8+dist(a,pos(w)))-(b.workers*8+dist(b,pos(w)))||a.id-b.id)[0];
  if (!current || current.workers>C.workersPerMine && best.workers<C.workersPerMine) {
    if(current) current.workers--;
    current=best; current.workers++; S.jobs[id(w)]=current.id;
    order('Mine',[w],{unit:current.mine},4);
  } else if(mining && actualMine!==id(current.mine)) {
    // The cached order may still be the home mine while the screen's direct order is live.
    scope.order('Mine',[w],{unit:current.mine});
  } else if(!mining || S.jobMines[id(w)]!==id(current.mine)) order('Mine',[w],{unit:current.mine},4);
  S.jobMines[id(w)]=id(current.mine);
}
// Mine jobs count miners en route and temporarily pulled militia.
const assigned = {};
for (const w of workers) {
  if (id(w)===S.scoutId || (usedWorkers[id(w)] && !wallMineReservations[id(w)]) || /^Build |^Repair$/.test(w.getCurrentOrderName() || '')) continue;
  const mine=S.jobMines[id(w)];
  assigned[mine]=(assigned[mine] || 0)+1;
}
const deficits=new Map(miningSites.map(b=>[id(b.mine),Math.max(0,C.workersPerMine-(assigned[id(b.mine)] || 0))]));
const missingMiners=Array.from(deficits.values()).reduce((sum,n)=>sum+n,0);
const queued = type => buildings.reduce((n,b) => n+(b.getUnitTypeNameInProductionQueAt(1)===type?1:0),0);
let workerCount=workers.length+queued('Worker');
let archers=army.filter(u=>u.getTypeName()==='Archer').length+queued('Archer');
let cats=army.filter(u=>u.getTypeName()==='Catapult').length+queued('Catapult');
const thirdReady=opening.thirdReady(archers,cats);
const expansionReady=!rebuildingForRetake && !emergency && !raided && !rushBarracks &&
  (thirdReady || startMiningBase);
const trade = S.trade || (S.trade = {});
const tradeLead = counterattackTrade(trade, scope.getUnitGoldTrade?.(), now, raided, C.commander.counterattackWindow);
const homeThreat = emergency || bases.some(b => b.threats.some(e => e.seen === now));
const wasAttacking = S.commander?.objective === 'attack';
const splitEscort=wasAttacking && expansionMission?.number>=4 && combatSupply>=40 &&
  !emergency && !homeThreat && !raided;
S.commander=selectCommanderObjective(S.commander,{
  expansionMission:splitEscort?null:expansionMission,
  tradeLead, homeThreat,
  expansionReady, castles:done('Castle').length, missingMiners, combatSupply, hardCap:scope.getCurrentSupply()>=cap,
  cap, firstAttackSent:S.firstAttackAt!==undefined,
  workerSupply:workers.length*scope.getTypeFieldValue('worker','supply'),
  cheapestCombatSupply:Math.min(scope.getTypeFieldValue('archer','supply'),scope.getTypeFieldValue('catapult','supply'))
},C.commander);
scope.traceVenibot?.('proposal',S.commander.objective,S.commander.reason);
// After a successful defense, use the probe's contact history to release the
// mobile group while a local detachment continues to cover any visible raid.
const postRaidWindow=S.perimeter?.lastContact && now-S.perimeter.lastContact<90;
if(!wasAttacking && postRaidWindow && tradeLead>=750 && army.length>=20 &&
  done('Castle').length>=3 && !emergency && !expansionMission &&
  !visible.some(e=>!e.building && e.type!=='Worker' && e.damage>0 &&
    bases.some(b=>b.finished && dist(b,e)<12))) {
  S.commander={objective:'attack',reason:'counterattack after perimeter contact',peak:combatSupply};
}
if(S.liftPlan&&!workers.length&&budget<cost('Worker')&&combatSupply>0){
  delete S.expansionMission;
  S.commander={objective:'attack',reason:'no miners or replacement funds',advancing:true,peak:combatSupply};
}
if(S.shipThreshold===4&&S.firstAttackAt!==undefined){
  // A routed field army should refill at home before another sortie.
  const remaining=army.filter(u=>u.getTypeId()==='gatlinggun'||u.getTypeId()==='catapult').length;
  if(remaining<9)S.rebuildLine=true;
  if(remaining>=24)S.rebuildLine=false;
  if(S.rebuildLine){
    S.forwardPush=null;
    S.nextPushCheck=now+5;
    S.commander={objective:'defend',reason:'regroup depleted field army'};
  }
}
// Choose a first siege push only against a ranged ground opening.
if(S.liftPlan && !S.beastContact && !homeThreat && !emergency && !raided &&
   S.firstAttackAt===undefined){
  const forts=done('Castle').length;
  const artillery=own.filter(u=>u.getTypeId()==='catapult').length;
  const ships=own.filter(u=>u.getTypeId()==='airship').length;
  const blocked=forts===2 && bases.length===2 && combatSupply>=54;
  // Early transports need a full screen. After the longer ground opening,
  // move sooner if still staffing mines, else wait for one ship per pair.
  const earlyLift=S.shipThreshold===2;
  const staffing=workers.length<=3*C.workersPerMine+1;
  const ready=forts>=3 && ((!earlyLift && staffing && combatSupply>=60) ||
    (combatSupply>=66 && (earlyLift || 2*ships>=artillery)) || combatSupply>=96);
  if(artillery>=5 && ships>=2 && (blocked || ready)){
    S.commander={objective:'attack',reason:blocked?'open the map for a third base':'siege timing',peak:combatSupply};
  }
}
scope.traceVenibot?.('decision',S.commander.objective,S.commander.reason);
const objective=S.commander.objective;
const attacking=objective==='attack';
if (attacking && !wasAttacking) delete trade.beforeRaid;
// A one-mine army can spend every delivery. After staffing the mine and starting
// the opening units, bank for the next Castle only if its site and builder exist.
const expansionWindow=!holdNatural && !rebuildingForRetake && (savingForFirstNatural || (!emergency && !raided)) && !rushBarracks && !S.pending.Castle &&
  (opening.naturalReady(workerCount,archers,savingForFirstNatural) ||
   thirdReady);
const forgeSlots=supply>=C.secondForgeSupply?2:Number(supply>=C.forgeSupply);
const assignedResearch=new Set();
// An idle Forge at the supply threshold can use gold held for an unplaced Castle.
if(S.economicTech && forgeSlots) scheduleForgeResearch();
if(expansionMission && missionBuilder && (independentNatural || army.some(u=>dist(pos(u),expansionMission)<12)))
  ensure('Castle',expansionMission.number);
else if(expansionWindow || (startMiningBase && !emergency && !rushBarracks)) ensure('Castle',targets.Castle);
// Keep expansion funds across gaps in vision. Purchases above the reserve may proceed.
castleReserve=!holdNatural && objective==='expand' && !S.pending.Castle && (!expansionMission || bases.length<expansionMission.number)?cost('Castle'):0;
if(startMiningBase && S.fourMineEconomy && !emergency && !rushBarracks && !S.pending.Castle) castleReserve=cost('Castle');
if(S.rebuildLine){
  if(reserved===castleReserve)reserved=0;
  castleReserve=0;
}
if(skyThreat && !S.pending.Castle){
  if(reserved===castleReserve)reserved=0;
  castleReserve=0;
}
reserved=Math.max(reserved,castleReserve);
function research(building,name,order,available=budget-reserved) {
  const facility=done(building).find(b=>!assignedResearch.has(id(b)) && !b.getUnitTypeNameInProductionQueAt(1));
  const level=scope.getUpgradeLevel(name);
  if(!facility || level===null || researching(building,name)) return;
  const upgrade=scope.getCommandFromCommandName(order).upgrade;
  if(level>=upgrade.maxLevel) return;
  const price=upgrade.getValue('cost',scope.player,true);
  if(available<price) { reserved=Math.max(reserved,price); return; }
  scope.order(order,[facility]);
  purchases.push(name+' upgrade');
  assignedResearch.add(id(facility));
  budget-=price;
}
function scheduleForgeResearch() {
  const upgrades=[['Damage','Attack Upgrade']];
  if(forgeSlots) upgrades.push(['Armor','Armor Upgrade']);
  upgrades.sort((a,b)=>scope.getUpgradeLevel(a[0])-scope.getUpgradeLevel(b[0]));
  const active=done('Forge').filter(b=>b.getUnitTypeNameInProductionQueAt(1)).length;
  // Below the threshold only fund the opening Damage level, after unit production.
  const target=forgeSlots || Number(!started('Forge','Damage'));
  let openings=target-active;
  for(const [name,command] of upgrades) {
    if(openings<=0) break;
    const before=assignedResearch.size;
    research('Forge',name,command,forgeSlots?budget:budget-reserved);
    if(assignedResearch.size>before) openings--;
  }
}
function scheduleTech() {
  if(!S.economicTech) return;
  if(!emergency && !rushBarracks && !startMiningBase) {
    ensure('Forge',1);
  }
  if(!forgeSlots) scheduleForgeResearch();

  if(!emergency && !rushBarracks && (forgeSlots===2 || (!startMiningBase && S.fourMineEconomy && done('Castle').length>=4))) ensure('Forge',2);
}
if(forgeSlots) scheduleTech();
// Round the desired Catapult share after each new order. A balanced
// five-order batch gives two Catapults and three Gatling Guns. Losses
// on either side shift as many free Workshops as needed to that type.
function prioritizeCatapult(cats,guns) {
  return S.liftPlan && !S.beastContact ? cats<=guns : Math.round(2*(cats+guns+1)/5)>cats;
}
const factionProducersUsed=new Set();
function train(b,type,command) {
  if(assignedResearch.has(id(b))||factionProducersUsed.has(id(b)))return false;
  if (b.isUnderConstruction()||b.getUnitTypeNameInProductionQueAt(1)) return false;
  const price=cost(type), needed=scope.getTypeFieldValue(type.toLowerCase(),'supply');
  // Leave space for launch Catapults while rebuilding a capped Archer army.
  const siegeRoom=!S.launched && S.phase>=4 && cats<C.attackMinCatapults && done('Workshop').length &&
    (type==='Archer' || (type==='Worker' && workerCount>=C.workerPriorityFloor)) ?
    (C.attackMinCatapults-cats)*scope.getTypeFieldValue('catapult','supply') : 0;
  if (budget-reserved<price||supply+needed>Math.min(capacity,cap-siegeRoom)) {
    if(!productionBlock) productionBlock=type+' waiting: '+(budget-reserved<price ?
      Math.max(0,budget-reserved)+'/'+price+' spendable gold.' : 'insufficient free supply after reservations.');
    return false;
  }
  purchases.push(type);
  scope.order(command,[b]); budget-=price; supply+=needed; return true;
}
// A Castle trains a single scout after three bases. Fly around the perimeter
// closest to home, then turn in behind the enemy starting position.
const bird=own.find(u=>u.getTypeId()==='bird');
const patrol=S.birdPatrol ||= {leg:0};
if(flank.length && enemyStarts.length){
  const route=S.gyroRoute||={leg:0};
  const lead=pos(flank[0]),goal=enemyStarts[0];
  const w=scope.getMapWidth()-3,h=scope.getMapHeight()-3;
  const hx=home.x<w/2?3:w, hy=home.y<h/2?3:h;
  const ex=goal.x<w/2?3:w,ey=goal.y<h/2?3:h;
  const path=Math.abs(home.x-goal.x)>Math.abs(home.y-goal.y)?
    [{x:home.x,y:hy},{x:ex,y:hy},{x:ex,y:goal.y},goal]:
    [{x:hx,y:home.y},{x:hx,y:ey},{x:goal.x,y:ey},goal];
  if(flank.length<2 || emergency || dragonPressure)route.leg=0;
  const antiAir=enemyWrappers.concat(enemyBuildings).filter(e=>
    e.getEffectiveValue('canAttackFlying') && e.getEffectiveValue('dmg')>0);
  const safety=p=>antiAir.every(e=>dist(pos(e),p)>e.getEffectiveValue('range')+2);
  const miners=enemyWrappers.filter(e=>e.getTypeId()==='worker' && dist(pos(e),lead)<12 && safety(pos(e)))
    .sort((a,b)=>dist(pos(a),lead)-dist(pos(b),lead)||byId(a,b));
  const group=flank.filter(u=>dist(pos(u),lead)<10);
  if(group.length>=2 && route.leg<3 && dist(lead,path[route.leg])<5)route.leg++;
  if(!safety(lead))route.flee=now+6;
  if(route.leg===3 && !miners.length && dist(lead,goal)<5)route.flee=now+12;
  for(const u of flank){
    const p=pos(u),withdraw=route.flee>now || !safety(p);
    const defend=emergency || dragonPressure || flank.length===1;
    const victim=miners[0];
    if(!withdraw && !defend && victim && dist(p,pos(victim))<12){
      if(u.getCurrentOrderName()!=='Attack'||u.getValue('targetUnit')?.id!==id(victim))
        scope.factionGame.order('Attack',[u],{unit:victim});
    }else{
      const q=defend||withdraw?home:dist(p,lead)>10?lead:group.length>=2?path[route.leg]:lead;
      if(dist(p,q)>3)scope.factionGame.order(defend?'AMove':'Move',[u],q);
    }
  }
  if(route.flee>now)route.leg=0;
}
const stalledExpansion=done('Castle').length===2 && bases.length===2 && supply>=60 &&
  S.beastContact && !S.liftPlan && workers.length>=16 && !S.pending.Castle;
if(!bird && !patrol.ordered && (done('Castle').length>=3 || stalledExpansion) && !emergency && !raided &&
   enemyStarts.length && !dragonPressure){
  const castle=done('Castle').find(b=>!b.getUnitTypeNameInProductionQueAt(1));
  if(castle && train(castle,'Bird','Train Bird')){
    patrol.ordered=now;
    factionProducersUsed.add(id(castle));
  }
}
if(bird && enemyStarts.length){
  const p=pos(bird),goal=enemyStarts[0];
  if(!patrol.route){
    const w=scope.getMapWidth()-2,h=scope.getMapHeight()-2;
    const hx=home.x<w/2?2:w,hy=home.y<h/2?2:h;
    const ex=goal.x<w/2?2:w,ey=goal.y<h/2?2:h;
    const routes=[
      [{x:hx,y:p.y},{x:hx,y:ey},{x:goal.x,y:ey}],
      [{x:p.x,y:hy},{x:ex,y:hy},{x:ex,y:goal.y}]
    ];
    const length=route=>route.reduce((sum,q,i)=>sum+dist(i?route[i-1]:p,q),0)+dist(route.at(-1),goal);
    patrol.route=routes.sort((a,b)=>length(a)-length(b))[1].concat([{x:goal.x,y:goal.y}]);
  }
  const danger=visible.filter(e=>e.air && e.damage>0 && dist(e,p)<e.range+4);
  if(!patrol.back && (danger.length || dragonPressure || patrol.leg>=patrol.route.length)){
    patrol.back=true;patrol.leg=Math.min(patrol.route.length-2,patrol.leg-1);
  }
  const q=patrol.route[patrol.leg]||home;
  if(dist(p,q)<3){
    if(patrol.back && patrol.leg<0)patrol.home=true;
    else patrol.leg+=patrol.back?-1:1;
  }
  if(!patrol.home){
    const dest=patrol.route[patrol.leg]||home;
    if(patrol.sent!==patrol.leg || bird.getCurrentOrderName()!=='Move'){
      scope.order('Move',[bird],{x:dest.x,y:dest.y});
      patrol.sent=patrol.leg;
    }
  }
}

// Builders and temporarily displaced miners still count toward the three-base economy.
const reliefWorkers=bases.length===3 && safeBases.length===3 && objective==='grow' ?
  Math.min(2,Math.max(0,workers.length+missingMiners-workerTarget)) : 0;
const productionTarget=bases.length===3 ? Math.min(C.maxWorkers,workerTarget+reliefWorkers) : objective==='grow' ?
  Math.min(C.maxWorkers,Math.max(workerTarget,workers.length+missingMiners)) : workerTarget;
const production={
  Worker() {
    for (const b of done('Castle')) if(coveredCastle(id(b)) && workerCount<productionTarget) {
      const hold=reserved;
      if(fundDefenders) reserved=Math.max(reserved,idleBarracks*cost('Archer'));
      if(workerCount<C.workerPriorityFloor || (expansionWindow && workerCount<workerTarget)) reserved=0;
      reserved=Math.max(reserved,castleReserve);
      if(raidPressure && idleBarracks && workers.length>=7 && archers<4 &&
         capacity-supply>=scope.getTypeFieldValue('archer','supply'))reserved=Math.max(reserved,cost('Archer'));
      if(train(b,'Worker','Train Worker')) workerCount++;
      reserved=hold;
    }
  },
  Catapult() {
    if(raidPressure || skyThreat || (!airPressure && cats>=1))return;
    for(const b of done('Workshop')) if(archers>=2 || (cats===0 && S.phase>=3)) {
      if(train(b,'Catapult','Construct Catapult')) cats++;
    }
  },
  Archer() {
    if((done('Barracks').length>=5 || (S.liftPlan && S.openingGuns?.length>=4 && done('Barracks').length>=2)))return;
    for(const b of done('Barracks')) {
      if(savingForFirstNatural && archers>=2 && (!expansionMission || budget<cost('Castle')+cost('Archer'))) break;
      const saving=reserved;
      if(saveFirstCat && !cats) reserved=Math.max(reserved,cost('Catapult'));
      if(archers<4 && (raidPressure || S.phase===1 && (rushBarracks||raided))) reserved=0;
      if(train(b,'Archer','Train Archer')) archers++;
      reserved=saving;
    }
  }
};
// Staff the new mining line before spending its available supply on reinforcements.
const staffExpansion=postOpening && workerTarget>3*C.workersPerMine && workerCount<workerTarget;
// Runs inside the shared production scheduler so purchases consume its gold and supply budgets.
if (done('Barracks').length) {
  const game=scope.factionGame;
  if(dragonPressure && done('Castle').length>=2 && !emergency)ensure('Workshop',3);
  if(dragonPressure)research('Workshop','Ballista Black Powder','Ballista Black Powder');
  const facilities=buildings.filter(b=>!assignedResearch.has(id(b)) && !b.isUnderConstruction() && !b.getUnitTypeNameInProductionQueAt(1));
  const nativeName=u=>u.getTypeId();
  const count=type=>own.filter(u=>nativeName(u)===type).length;
  const idle=type=>facilities.filter(b=>nativeName(b)===type);
  function buy(b,command,type,upgrade=false) {
    if(!b || factionProducersUsed.has(id(b)))return false;
    if(dragonPressure && count('ballista')<8 && (type==='catapult' && count('catapult')>=3 ||
       type==='gatlinggun' && count('gatlinggun')>=8))return false;
    if(dragonPressure && (type==='catapult'||type==='gatlinggun') && count('ballista')<6 &&
       done('Workshop').length && supply+7>Math.min(capacity,cap))return false;
    const price=game.getTypeFieldValue(type,'cost');
    const pop=upgrade?0:game.getTypeFieldValue(type,'supply');
    if(budget-reserved<price || supply+pop>Math.min(capacity,cap))return false;
    game.order(command,[b]);
    factionProducersUsed.add(id(b));
    budget-=price;supply+=pop;
    return true;
  }
  {
    const guns=count('gatlinggun');
    S.antiAirLift=dragonPressure&&!S.liftPlan;
    const transports=own.filter(u=>nativeName(u)==='airship');
    const aboard=transports.reduce((n,u)=>n+game.getLoadedUnits(u).filter(c=>nativeName(c)==='catapult').length,0);
    const siege=count('catapult')+aboard;
    if(S.liftPlan&&siege>=S.shipThreshold)S.liftReady=true;
    if(S.liftReady){
      const pending=done('Workshop').filter(b=>b.getUnitTypeNameInProductionQueAt(1)==='Archer').length;
      const target=Math.floor(siege/2);
      if(transports.length+pending<target)buy(idle('advancedworkshop')[0],'Construct Airship','airship');
    }
    if(S.antiAirLift && count('ballista')>=6 &&
       transports.length+done('Workshop').filter(b=>b.getUnitTypeNameInProductionQueAt(1)==='Archer').length<Math.min(3,Math.floor(count('ballista')/3)))
      buy(idle('advancedworkshop')[0],'Construct Airship','airship');
    const flyers=memory.filter(e=>e.flying && !e.building && now-e.seen<=60).length;
    const desiredBallistas=dragonPressure?Math.max(8,Math.min(14,flyers)):airPressure?Math.min(5,Math.max(1,Math.ceil(flyers/2))):0;
    if(count('ballista')<desiredBallistas){
      for(const shop of idle('advancedworkshop').slice(0,desiredBallistas-count('ballista'))){
        if(!buy(shop,'Construct Ballista','ballista') && (dragonPressure || !count('ballista'))){
          reserved=Math.max(reserved,game.getTypeFieldValue('ballista','cost'));
        }
      }
    }
    // An infantry army on the ground leaves a route over the tree line.
    if(!S.beastContact && visible.some(e=>e.type==='Soldier'))S.infantrySeen=now;
    if(visible.some(e=>['Catapult','Gatling Gun','Gyrocraft','Dragon','Ballista'].includes(e.type)))S.mechanicalThreat=true;
    const canFly=!visible.some(e=>!e.building && e.damage>0 && e.type!=='Worker' && bases.some(b=>dist(e,b)<30)) && now-S.infantrySeen<90 && !S.beastContact && !S.mechanicalThreat && !dragonPressure && !emergency && !raided && done('Castle').length>=2 &&
      guns>=4 && siege>=1 && workers.length>=16;
    if(canFly && done('Castle').length>=3 && budget-reserved>=cost('Mill') && !typed('Mill').length)ensure('Mill',1);
    if(!S.mechanicalThreat && !dragonPressure && (S.raidOrders||0)<2 && count('gyrocraft')<2 && guns>=2){
      for(const mill of idle('mill'))if(buy(mill,'Construct Gyrocraft','gyrocraft'))S.raidOrders=(S.raidOrders||0)+1;
    }
    const liveGuns=own.filter(u=>nativeName(u)==='gatlinggun').map(id);
    const recentLosses=(S.screenLosses||[]).filter(t=>now-t<=120);
    for(const key of S.lastGuns||[])if(!liveGuns.includes(key))recentLosses.push(now);
    S.lastGuns=liveGuns;
    S.screenLosses=recentLosses;
    const wolvesAtMine=visible.filter(e=>e.type==='Wolf' && bases.some(b=>dist(e,b)<32)).length;
    if(wolvesAtMine>=2)S.lastMechWolfRaid=now;
    const canCover=(recentLosses.length<2) && guns>=3 && !siege &&
      !done('Barracks').some(b=>b.getUnitTypeNameInProductionQueAt(1)==='Catapult');
    const protectMiners=guns<5 && !canCover && now-(S.lastMechWolfRaid??-100)<=45;
    // Count completed guns once. Casualties after the opening must not restart it.
    const openingGuns=S.openingGuns ||= [];
    for(const u of own){
      if(openingGuns.length>=4)break;
      if(nativeName(u)==='gatlinggun' && !openingGuns.includes(id(u)))openingGuns.push(id(u));
    }
    const shops=done('Barracks');
    if(raidPressure || openingGuns.length<4 && (shops.length>=5 || guns>=1 || protectMiners)){
      S.workshopPlan=null;
      for(const shop of idle('workshop'))buy(shop,'Construct Gatling Gun','gatlinggun');
    }else if(shops.length>=5 || (S.liftPlan && shops.length>=2)){
      // This adapter calls queued Gatling Guns Archers. Only count the
      // standard Workshops here, since Advanced Workshops also make Ballistas.
      let catsQueued=0,gunsQueued=0;
      for(const shop of shops){
        const order=shop.getUnitTypeNameInProductionQueAt(1);
        if(order==='Catapult')catsQueued++;
        if(order==='Archer')gunsQueued++;
      }
      const orders=[];
      for(const shop of idle('workshop')){
        const moreSiege=prioritizeCatapult(siege+catsQueued,guns+gunsQueued);
        const type=moreSiege?'catapult':'gatlinggun';
        if(!buy(shop,moreSiege?'Construct Catapult':'Construct Gatling Gun',type))break;
        if(moreSiege)catsQueued++;else gunsQueued++;
        orders.push(type);
      }
      S.workshopPlan={siege,guns,catsQueued,gunsQueued,orders};
    }else{
      S.workshopPlan=null;
      if(protectMiners)for(const shop of idle('workshop'))buy(shop,'Construct Gatling Gun','gatlinggun');
      const wanted=!protectMiners && guns>=1?Math.min(7,Math.ceil(guns/2)):0;
      if(siege<wanted)for(const shop of idle('workshop').slice(0,wanted-siege))
        buy(shop,'Construct Catapult','catapult');
    }
    if(airPressure && !skyThreat && done('Castle').length>=2 && guns+siege>=5 && workers.length>=16)ensure('Mill',1);
    if(airPressure && count('gyrocraft')<2)for(const mill of idle('mill'))buy(mill,'Construct Gyrocraft','gyrocraft');
    if(!skyThreat && !S.liftPlan && airPressure && count('airship')<1 && count('ballista')>=1)
      buy(idle('advancedworkshop')[0],'Construct Airship','airship');
  }
}

if(staffExpansion) production.Worker();
for(const type of (raidPressure?['Archer','Worker']:C.commander.priority[objective])) {
  if(type!=='Worker' || !staffExpansion) production[type]();
}
productionFinished=true;
if(secondBarracksRequested)ensure('Barracks',2);
if(!forgeSlots) scheduleTech();
if (!emergency && !rushBarracks) {
  for (const type of ['Workshop','Barracks','Castle']) {
    if (typed(type).length>=targets[type] || S.pending[type]) continue;
    if(type==='Workshop' && deferWorkshop) continue;
    if(type==='Barracks' && S.phase>=4 && typed('Barracks').length>=2 && !S.filledThreeBases) { blocking='staffing three mines before additional Barracks'; break; }
    if(type==='Barracks' && fundDefenders) { blocking='filling idle Barracks under threat'; break; }
    if (type==='Castle') {
      if(holdNatural || postOpening || expansionWindow || rebuildingForRetake) break;
      const reason=opening.constructionBlock(workerCount,archers,savingForFirstNatural,preparingThird);
      if(reason) { blocking=reason; break; }
    }
    const submitted=ensure(type,targets[type]);
    if(!submitted && type==='Barracks' && S.phase>=4 && typed('Castle').length<3 &&
       done('Barracks').length>=2 && budget>=cost('Castle') && !S.pending.Castle) continue;
    break;
  }
}
if(fundingNatural && S.pending.Castle) reserved=0;
else if(fundingNatural && blocking.startsWith('no visible')) blocking='saving for recently surveyed second Castle';
// In this alternative to early rush scouting, spend only after this tick's
// production and expansion orders, keeping enough to build the Castle immediately.
if(C.surplusDefenseBarracks && S.phase===1 && typed('Castle').length===1 && !S.pending.Castle &&
   done('Barracks').length===1 && typed('Barracks').length===1 && !S.pending.Barracks &&
   bases.some(b=>b.finished && now-(S.raids[b.id]??-Infinity)<90) &&
   budget>=Math.max(cost('Castle'),reserved)+cost('Barracks')+cost('Archer')) {
  if(ensure('Barracks',2)) S.surplusDefenseTime=now;
}

// Scouting uses one Archer (a worker only before archers exist). It visits free mines
// and enemy starts, turns back on contact, and rejoins after a bounded mission.
if(attacking && army.some(u=>id(u)===S.scoutId)) S.scoutId=null;
let scout=byID[S.scoutId];
// Keep the opening miner on gold through the first two Archer purchases.
// Leave up to the last 100 gold to be delivered while it travels and surveys.
const naturalSurveyReady=!savingForFirstNatural ||
  (workerCount>=12 && archers>=2 && budget>=cost('Castle')-100);
const needsSurvey=bases.length>=4 && !expansionMission && (typed('Castle').length<targets.Castle || (S.economicTech && bases.length===3)) && !S.pending.Castle;
// The survey worker can turn back before reaching a mine. Give spare Archers a
// persistent destination independent of the worker's health or current treasury.
const canSecureMine=needsSurvey && S.phase<=3 && army.length>=8 && !emergency;
const hostileSite=p=>memory.some(e=>e.building && dist(e,p)<16);
if(!canSecureMine) S.secureMine=null;
else if(!S.secureMine || now-S.secureMine.time>60 || (!S.secureMine.empty && hostileSite(S.secureMine))) {
  // A route can be pathable while a mobile enemy keeps turning our escort back.
  // Try a different home-side mine if a full escort mission never reached vision.
  if(S.secureMine && !S.secureMine.empty && now-S.secureMine.time>60 &&
      !(S.surveyedMines[S.secureMine.mine]?.time>=S.secureMine.time)) {
    S.deferredMine={mine:S.secureMine.mine,until:now+65};
  }
  const near=expansionMines.filter(m=>mineAvailable(m) && !bases.some(b=>dist(b,pos(m))<14) &&
    !hostileSite(pos(m)) && enemyStarts.every(e=>dist(e,pos(m))>dist(home,pos(m))))
    .sort((a,b)=>dist(pos(a),home)-dist(pos(b),home)||id(a)-id(b)).slice(0,4);
  const origin=army[0],from=reachableFrom(origin,home.x,home.y);
  const routes=[];
  if(from) for(const m of near) {
    const p=pos(m),edge=scope.getClosestReachableField(from.x,from.y,p.x,p.y);
    if(!edge||dist(edge,p)>4) continue;
    const length=scope.getGroundDistance(from.x,from.y,edge.x,edge.y);
    if(length>=0) routes.push({...p,length,mine:id(m)});
  }
  const deferred=route=>Number(S.deferredMine?.until>now && route.mine===S.deferredMine.mine);
  routes.sort((a,b)=>deferred(a)-deferred(b)||a.length-b.length||a.mine-b.mine);
  S.secureMine=routes.length?{...routes[0],time:now}:{time:now,empty:true};
}
const securedGoal=S.secureMine&&!S.secureMine.empty?S.secureMine:null;
if(securedGoal && army.filter(u=>dist(pos(u),securedGoal)<10).length>=2 &&
   !visible.some(e=>e.damage>0 && dist(e,securedGoal)<12)) delete S.unsafeMines[securedGoal.x+','+securedGoal.y];
const accompanied=scout && army.filter(u=>S.assignment[id(u)]==='escort' && dist(pos(u),pos(scout))<8).length>=2;
const maintainingSite=needsSurvey && scout && S.viableExpansion && now-S.viableExpansion.time<6 &&
  dist(pos(scout),S.viableExpansion)<16;
const scoutRetry=needsSurvey?8:C.scoutFrequency;
const scoutFallback=scout?.getTypeName()==='Archer' && scoutCover(scout);
if(S.scoutId&&!scout) { S.scoutId=null; S.nextScout=now+scoutRetry; }
if(scout && ((!maintainingSite && now-S.scoutSince>(needsSurvey?C.expansionScoutDuration:C.scoutDuration))||scout.getCurrentHP()<scout.getEffectiveValue('hp')*0.7||
    visible.some(e=>e.type!=='Worker'&&e.damage>0&&dist(e,pos(scout))<(accompanied?5:C.scoutDangerRadius)))) {
  if(needsSurvey && S.surveyMinePoint && dist(pos(scout),S.surveyMinePoint)<15) S.unsafeMines[S.surveyMine]=now+60;
  if(scout.getTypeName()==='Worker' && safeBases[0]?.mine) order('Mine',[scout],{unit:safeBases[0].mine},2);
  else if(scoutFallback && visible.some(e=>e.type==='Wolf' && dist(e,pos(scout))<C.scoutDangerRadius))returnScout(scout,scoutFallback);
  else move(scout,home);
  S.scoutId=null; scout=null; S.nextScout=now+scoutRetry;
}
if(!S.returningScout && !expansionMission && (bases.length>=4 || typed('Castle').length>=targets.Castle) && (!attacking || needsSurvey)&&!scout&&now>=S.nextScout&&!emergency && naturalSurveyReady && (needsSurvey || (S.phase>=2 && !(now<S.naturalHold?.until)))) {
  const fullHealth = u => u.getCurrentHP() >= u.getEffectiveValue('hp');
  const scoutWorkers = needsSurvey ? workers.filter(fullHealth) : workers;
  const surveyor=needsSurvey&&workers.length>=8?builderNear(home,false,scoutWorkers):null;
  scout=surveyor || (!attacking && army.find(u=>id(u)!==S.armyIntel?.id && !forwardMembers.has(id(u)) && !S.wallSeats[id(u)] && !assetGuards.has(id(u))&&u.getTypeName()==='Archer'&&(needsSurvey ? fullHealth(u) : u.getCurrentHP()>=u.getEffectiveValue('hp')*0.7)&&!String(S.assignment[id(u)]).startsWith('defend:'))) || (!army.length&&workers.length>=9?builderNear(home,false,scoutWorkers):null);
  if(scout) { S.scoutId=id(scout); S.scoutSince=now; S.scoutIndex++; delete S.jobs[id(scout)]; }
  else S.nextScout=now+5;
}
if(scout) {
  const expansionNeeded=needsSurvey;
  const points=(expansionNeeded?expansionMines:mines).filter(m=>surveySafe(m)&&mineAvailable(m)&&(!postOpening || !lowMine(m))&&!bases.some(b=>dist(b,pos(m))<14)&&
    !memory.some(e=>(e.building||e.damage>0)&&dist(e,pos(m))<13)).map(pos);
  if(securedGoal && !points.some(p=>p.x===securedGoal.x&&p.y===securedGoal.y)) points.push(securedGoal);
  if(!expansionNeeded) points.push(...enemyStarts);
  if(points.length) {
    points.sort(compareHomeDistance);
    if (expansionNeeded) points.splice(6);
    const routeKey=expansionNeeded ? points.map(p=>p.x+','+p.y).join('/') : '';
    if(expansionNeeded && (!S.mineRoutes || S.mineRoutes.key!==routeKey || now-S.mineRoutes.time>30)) {
      S.mineRoutes={time:now,key:routeKey,costs:mineRouteCosts(scout,points)};
    }
    const rank=p=>expansionNeeded?(S.mineRoutes.costs[p.x+','+p.y]??Infinity):dist(p,home);
    points.sort((a,b)=>rank(a)-rank(b)||a.x-b.x||a.y-b.y);
    let target=securedGoal || (expansionNeeded?points[0]:points[S.scoutIndex%points.length]);
    if(!expansionNeeded&&dist(pos(scout),target)<7) { S.scoutIndex++; target=points[S.scoutIndex%points.length]; }
    // At the mine itself a worker can see the mine but lose sight of legal Castle footprints.
    if(expansionNeeded) {
      const mineKey=target.x+','+target.y;
      S.surveyMinePoint={x:target.x,y:target.y};
      if (S.surveyMine!==mineKey) { S.surveyMine=mineKey; S.surveyAngle=0; S.surveyChange=now; }
      if(blocking==='saving '+cost('Castle')+' gold for Castle') S.surveyChange=now;
      if(now-S.surveyChange>10) { S.surveyAngle++; S.surveyChange=now; }
      const angle=Math.atan2(home.y-target.y,home.x-target.x)+S.surveyAngle*Math.PI/4;
      target={x:target.x+7*Math.cos(angle),y:target.y+7*Math.sin(angle)};
      // Keep surveying the same footprint as movement changes which corners are visible.
      if(S.footprintSurvey?.mine!==mineKey || maintainingSite) S.footprintSurvey=null;
      if(!maintainingSite && !S.footprintSurvey && castleSurvey?.mine===mineKey)
        S.footprintSurvey={...castleSurvey,since:now};
      if(S.footprintSurvey) {
        const {x,y,size}=S.footprintSurvey;
        const hidden=[[x,y],[x+size-1,y],[x,y+size-1],[x+size-1,y+size-1]].filter(([cx,cy])=>!scope.canSeeField(cx,cy));
        if(hidden.length && now-S.footprintSurvey.since<10 && !S.footprintSurvey.tile) {
          const middle={x:hidden.reduce((v,c)=>v+c[0],0)/hidden.length,y:hidden.reduce((v,c)=>v+c[1],0)/hidden.length};
          S.footprintSurvey.tile=mineSurveyTile(scout,middle,S.surveyMinePoint);
        }
        if(!hidden.length || now-S.footprintSurvey.since>=10 || !S.footprintSurvey.tile) {
          S.surveySkip={x,y,until:now+20}; S.footprintSurvey=null;
        }
      }
      target=S.footprintSurvey?.tile || mineSurveyTile(scout,target,S.surveyMinePoint) ||
        mineSurveyTile(scout,S.surveyMinePoint,S.surveyMinePoint);
      if(target) S.escortPoint={x:target.x,y:target.y,time:now};
    }
    const cover=scout.getTypeName()==='Archer' && (scoutFallback || scoutCover(scout));
    if(target && cover && wolfCutsOffScout(scout,maintainingSite?S.viableExpansion:target,cover)){
      returnScout(scout,cover);
      scout=null; S.nextScout=now+scoutRetry;
    } else if(maintainingSite && dist(pos(scout),S.viableExpansion)<6) order('Stop',[scout],null,5);
    else if(maintainingSite) move(scout,S.viableExpansion);
    else if(expansionNeeded && target) order('Move',[scout],target,3);
    else if(target) move(scout,target);
  }
}

// Shared by Mech and the Archer opening. Expansion surveys keep their own scout.
// Only live sightings count. Remembered enemies must not reset the clock.
scoutQuietFront((S.beastContact && !postOpening) || (bird && !patrol.home));

// Squads retain members and objectives. Threat-weighted greedy assignment shortlists
// defense; only the two most important local engagements receive simulation budgets.
const naturalSite=bases.find(b=>b.id===S.naturalId);
const fundedSite=S.phase===1 && (S.pending.Castle || (budget>=200 && now-S.viableExpansion?.time<6 && S.viableExpansion));
if(!rebuildingForRetake && (openingCastle || fundedSite)) {
  const site=openingCastle || fundedSite;
  S.naturalHold={x:site.x,y:site.y,until:now+20};
} else if(naturalSite && S.naturalHold && now<S.naturalHold.until && naturalSite.threats.some(e=>e.seen===now && dist(e,naturalSite)<15)) {
  S.naturalHold.until=now+20;
}
const commitNatural=!independentNatural && !attacking && S.naturalHold && now<S.naturalHold.until && !rebuildingForRetake;
if(commitNatural && army.some(u=>id(u)===S.scoutId)) { S.scoutId=null; S.nextScout=now+10; }
// A perimeter Archer belongs to its local group. Recall it on contact and
// let the combat allocator take priority as soon as it rejoins the line.
function perimeterProbe() {
  const state=S.perimeter || (S.perimeter={next:0,losses:0,contacts:0,sorties:0});
  const unit=byID[state.unit];
  const sites=bases.filter(b=>b.finished && b.mine);
  if(state.unit!=null && !unit) {
    state.losses++;
    state.next=now+90;
    state.unit=null;
  }
  if(unit) {
    const site=sites.find(b=>b.id===state.base);
    const close=visible.some(e=>e.damage>0 && dist(e,pos(unit))<Math.max(12,e.range+6));
    if(close && !state.returning) {state.contacts++;state.lastContact=now;}
    if(close || attacking || !site || unit.getCurrentHP()<unit.getEffectiveValue('hp')*.8) state.returning=true;
    if(assetGuards.has(id(unit)) || S.scoutId===id(unit) || (state.returning && dist(pos(unit),site||home)<7)) {
      state.unit=null;
      state.next=now+20;
      return null;
    }
    move(unit,state.returning ? site||home : state.point);
    return id(unit);
  }
  if(attacking || sites.length<3 || now<state.next || state.losses>=2) return null;
  state.next=now+5;
  const enemy=enemyStarts[0];
  if(!enemy) return null;
  const archers=army.filter(u=>u.getTypeName()==='Archer' && !assetGuards.has(id(u)) && !S.wallSeats[id(u)] && id(u)!==S.scoutId);
  for(const site of sites.sort((a,b)=>dist(a,enemy)-dist(b,enemy)||a.id-b.id)) {
    const nearby=archers.filter(u=>dist(pos(u),site)<14);
    if(nearby.length<10 || visible.some(e=>e.damage>0 && dist(e,site)<23)) continue;
    const bearing=Math.atan2(enemy.y-site.y,enemy.x-site.x);
    for(const offset of [0,0.5,-0.5,1,-1]) {
      const point={x:Math.round(site.x+16*Math.cos(bearing+offset)),y:Math.round(site.y+16*Math.sin(bearing+offset))};
      if(point.x<1 || point.y<1 || point.x>=scope.getMapWidth()-1 || point.y>=scope.getMapHeight()-1 || !scope.positionIsPathable(point.x,point.y)) continue;
      const scout=nearby.filter(u=>u.getCurrentHP()>=u.getEffectiveValue('hp')).sort((a,b)=>dist(pos(a),point)-dist(pos(b),point)||byId(a,b))[0];
      if(!scout || !onWalkableField(scout)) continue;
      const length=scope.getGroundDistance(Math.ceil(scout.getX()),Math.ceil(scout.getY()),point.x,point.y);
      if(!(length>0 && length<=22) || memory.some(e=>e.damage>0 && now-e.seen<15 && dist(e,point)<12)) continue;
      Object.assign(state,{unit:id(scout),base:site.id,point,returning:false,sorties:state.sorties+1});
      move(scout,point);
      return id(scout);
    }
  }
  return null;
}
const perimeterId=perimeterProbe();
// Only detach the battery when Dragons threaten a base.
const intercept=dragonPressure && visible.some(e=>e.type==='Dragon' && bases.some(b=>dist(b,e)<30));
if(intercept){
  const incoming=visible.filter(e=>e.type==='Dragon');
  const line=bases.filter(b=>b.finished);
  const distanceToLine=e=>Math.min(...line.map(f=>dist(f,e)));
  const target=line.length ? incoming.sort((a,b)=>distanceToLine(a)-distanceToLine(b)||a.id-b.id)[0]:null;
  const q=target||home;
  for(const u of army.filter(u=>u.getTypeId()==='ballista')){
    if(dist(pos(u),q)>7)move(u,q);
    else if(!target && u.getCurrentOrderName()!=='Hold Position')order('Hold Position',[u],null,2);
  }
}
const readyArmy=army.filter(u=>!(intercept && u.getTypeId()==='ballista') && !(S.antiAirLift&&u.getTypeId()==='airship') && id(u)!==S.armyIntel?.id && !forwardMembers.has(id(u)) && id(u)!==perimeterId && !S.wallSeats[id(u)] && id(u)!==S.scoutId && !assetGuards.has(id(u)));
const threats=bases.filter(b=>(!expansionMission || independentNatural) && !attacking && !commitNatural && b.defenseDemand>12).sort((a,b)=>b.defenseDemand-a.defenseDemand||a.id-b.id);
const desired={};
for (const [contact,plan] of Object.entries(S.assetDefence)) {
  for (const guard of plan.guards) desired[guard]='asset-defence:'+contact;
}
let available=readyArmy.slice();
// Suspend distant army missions when the measured time to assemble a
// power-matched group is longer than the raid's time to reach the miners.
function lateRaidRecall() {
  const sites=bases.filter(b=>b.finished && b.mine);
  if(sites.length<3 || army.length<14) return null;
  let worst=null;
  for(const base of sites) {
    const miners=workers.filter(w=>dist(pos(w),base)<13);
    if(miners.length<4) continue;
    const enemies=visible.filter(e=>!e.building && e.type!=='Worker' && !e.flying && e.damage>0 &&
      dist(e,base)<29 && !sites.some(b=>dist(b,e)<dist(base,e)));
    if(enemies.length<6) continue;
    const power=enemies.reduce((sum,e)=>sum+P.power(e),0);
    const enemyETA=Math.max(0,Math.min(...enemies.map(e=>Math.min(...miners.map(w=>P.edge(e,ownSnapshots[id(w)])-e.range))/Math.max(.1,e.speed))));
    const candidates=army.map(u=>ownSnapshots[id(u)]).filter(a=>a.ground)
      .map(a=>({a,eta:Math.max(0,dist(a,base)-a.range-5)/Math.max(.1,a.speed)}))
      .sort((a,b)=>a.eta-b.eta||a.a.id-b.a.id);
    let cover=base.support,readyAt=Infinity;
    for(const {a,eta} of candidates) {
      cover+=P.power(a);
      if(cover>=power*1.3) {readyAt=eta;break;}
    }
    if(readyAt<=enemyETA+2) continue;
    if(!worst || power>worst.power) worst={base:base.id,power,time:now};
  }
  if(worst) S.lateRaid=worst;
  const warning=S.lateRaid;
  if(!warning || now-warning.time>=17) return null;
  const site=sites.find(b=>b.id===warning.base);
  if(!site) return null;
  const team=available.filter(u=>!visible.some(e=>e.damage>0 && dist(e,site)>29 &&
    P.edge(ownSnapshots[id(u)],e)<=Math.max(ownSnapshots[id(u)].range,e.range)))
    .sort((a,b)=>dist(pos(a),site)/ownSnapshots[id(a)].speed-dist(pos(b),site)/ownSnapshots[id(b)].speed||byId(a,b));
  const ids=[];
  let power=site.support+army.filter(u=>assetGuards.has(id(u)) && dist(pos(u),site)<14)
    .reduce((s,u)=>s+P.power(ownSnapshots[id(u)]),0);
  for(const u of team) {
    if(power>=warning.power*1.45) break;
    power+=P.power(ownSnapshots[id(u)]);
    ids.push(id(u));
  }
  return ids.length ? {time:now,base:site.id,units:ids,hold:[]} : null;
}
// Escalate to arrival-time defense when a raid has demonstrated that it can
// kill miners in quick succession. A single lost surveyor is not a mine raid.
function observedFastMiningLoss() {
  if(S.fastMiningLoss) return true;
  const sites=bases.filter(b=>b.finished && b.mine);
  if(sites.length<3 || army.length<10) return false;
  const last=S.recentMinerDeath || (S.recentMinerDeath={});
  for(const [wid,site] of Object.entries(S.exposedMiners || {})) {
    if(byID[wid]) continue;
    if(now-last[site]<=10) {S.fastMiningLoss={site:Number(site),time:now};return true;}
    last[site]=now;
  }
  const exposed=S.exposedMiners={};
  // The home and nearest mining expansion already use dedicated defense.
  const outer=sites.slice().sort((a,b)=>dist(a,home)-dist(b,home)||a.id-b.id).slice(2);
  const raids=outer.filter(b=>visible.some(e=>!e.building && e.type!=='Worker' && e.damage>0 && dist(e,b)<22));
  for(const w of workers) {
    const site=raids.slice().sort((a,b)=>dist(pos(w),a)-dist(pos(w),b)||a.id-b.id)[0];
    if(site && dist(pos(w),site)<13) exposed[id(w)]=site.id;
  }
  return false;
}
const relief=S.relief=(observedFastMiningLoss() && lateRaidRecall()) || forecastBaseRelief(available);
const reliefBase=relief && bases.find(b=>b.id===relief.base);
if(relief?.units.length && reliefBase) {
  for(const u of available) if(relief.units.includes(id(u)) || relief.hold.includes(id(u))) desired[id(u)]='relief';
  available=available.filter(u=>desired[id(u)]!=='relief');
  S.squads.relief={state:'defend',since:relief.time,objective:{x:reliefBase.x,y:reliefBase.y}};
}
for(const b of threats) {
  const name='defend:'+b.id;
  let need=Math.max(0,b.defenseDemand*C.defenseMargin-b.support), assigned=0;
  const candidates=available.slice().sort((a,c)=> {
    const score=u=>dist(pos(u),b)/(ownSnapshots[id(u)].speed||1) - (S.assignment[id(u)]===name?C.assignmentSeconds:0);
    return score(a)-score(c)||id(a)-id(c);
  });
  for(const u of candidates) {
    if(assigned>=need) break;
    desired[id(u)]=name; assigned+=P.power(ownSnapshots[id(u)]);
    available=available.filter(v=>id(v)!==id(u));
  }
  S.squads[name]=S.squads[name]||{state:'defend',since:now};
  S.squads[name].objective={x:b.x,y:b.y};
}
// Clear hostile production on our side of the map with a limited defensive detachment.
// Once a location is visibly cleared, its building disappears from copied memory.
const forwardProduction=!attacking && !emergency && memory.filter(e=>
  ['Barracks','Wolves Den'].includes(e.type) && now-e.seen<90 &&
  bases.some(b=>b.finished && dist(b,e)<27 && enemyStarts.every(p=>dist(p,e)>dist(b,e)+8)) &&
  !memory.some(t=>t.building&&t.damage>0&&dist(e,t)<10))
  .sort((a,b)=>dist(a,home)-dist(b,home)||a.id-b.id)[0];
const counterTarget=available.length>=8 && forwardProduction || opening.pressureTarget?.(available);
if(!expansionMission && !commitNatural && counterTarget) {
  const team=available.filter(u=>u.getTypeName()==='Archer').sort((a,b)=>
    (S.assignment[id(a)]==='counter'?-1:0)-(S.assignment[id(b)]==='counter'?-1:0)||
    dist(pos(a),counterTarget)-dist(pos(b),counterTarget)||id(a)-id(b))
    .slice(0,forwardProduction ? Math.min(10,Math.floor(available.length/2)) : available.length);
  for(const u of team) desired[id(u)]='counter';
  available=available.filter(u=>desired[id(u)]!=='counter');
  S.squads.counter=S.squads.counter||{state:'counter',since:now};
  S.squads.counter.objective={x:counterTarget.x,y:counterTarget.y};
}
const unfinishedBase=bases.find(b=>!b.finished);
if(independentNatural && missionBuilder && bases.length<expansionMission.number && !S.pending.Castle) {
  const site=S.viableExpansion;
  let goal=site && site.time===now ? site : expansionMission;
  if(goal===expansionMission){
    const pad=openingPlan?.mine===expansionMission.mine && openingPlan.castle;
    if(pad) goal={x:pad.x+1,y:pad.y+1};
    else if(dist(pos(missionBuilder),expansionMission)<5 || expansionMission.surveySince!==undefined){
      expansionMission.surveySince??=now;
      const angle=Math.atan2(home.y-goal.y,home.x-goal.x)+Math.floor((now-expansionMission.surveySince)/5)*Math.PI/4;
      goal={x:goal.x+7*Math.cos(angle),y:goal.y+7*Math.sin(angle)};
    }
  }
  if(dist(pos(missionBuilder),goal)>3) move(missionBuilder,goal);
}
const escortPoint=independentNatural ? null : expansionMission || (commitNatural ? S.naturalHold : unfinishedBase || securedGoal || (needsSurvey && S.escortPoint && now-S.escortPoint.time<16 && budget>=200 ? S.escortPoint : null));
// Keep a fighting group at the exposed mine when the expansion escort
// crosses to the other side of the economy.
const producing=bases.filter(b=>b.finished && b.mine);
const recentRaid=producing.map(base=>{
  const enemies=memory.filter(e=>!e.building && e.type!=='Worker' && e.damage>0 &&
    !e.lastPositionCleared && now-e.seen<12 && dist(e,base)<30 &&
    !producing.some(other=>dist(e,other)<dist(e,base)));
  return {base,power:enemies.reduce((sum,e)=>sum+observedPower(e),0),count:enemies.length};
}).filter(r=>r.count>=3).sort((a,b)=>b.power-a.power||a.base.id-b.base.id)[0];
const isolatedMine=!attacking && escortPoint && producing.filter(b=>dist(b,escortPoint)>25)
  .sort((a,b)=>dist(a,enemyStarts[0]||home)-dist(b,enemyStarts[0]||home)||a.id-b.id)[0];
const protectedMine=recentRaid?.base || isolatedMine;
if(protectedMine && producing.length>=3 && readyArmy.length>=15) {
  let count=Math.ceil(readyArmy.length*.5);
  if(recentRaid) {
    const powerPerUnit=totalPower/army.length;
    count=Math.min(available.length,Math.ceil(Math.max(0,recentRaid.power*1.35-protectedMine.support)/powerPerUnit));
  }
  const guards=available.slice().sort((a,b)=>dist(pos(a),protectedMine)-dist(pos(b),protectedMine)||byId(a,b)).slice(0,count);
  for(const u of guards) desired[id(u)]='mine-guard';
  available=available.filter(u=>desired[id(u)]!=='mine-guard');
  S.squads['mine-guard']={state:'defend',since:now,objective:{x:protectedMine.x,y:protectedMine.y}};
}
if((!attacking || splitEscort) && escortPoint && (expansionMission || commitNatural || (S.phase<=3 && available.length>=4 && (!raided || (securedGoal && available.length>=8))))) {
  const escortCount=Math.min(splitEscort?3:securedGoal?12:7,Math.floor(available.length/2));
  const escorts=(!splitEscort && expansionMission) || commitNatural ? available.slice() : available.filter(u=>u.getTypeName()==='Archer').sort((a,b)=>
    (S.assignment[id(a)]==='escort'?-1:0)-(S.assignment[id(b)]==='escort'?-1:0)||
    dist(pos(a),escortPoint)-dist(pos(b),escortPoint)||id(a)-id(b)).slice(0,escortCount);
  for(const u of escorts) desired[id(u)]='escort';
  available=available.filter(u=>desired[id(u)]!=='escort');
  S.squads.escort=S.squads.escort||{state:'escort',since:now};
  S.squads.escort.objective={x:escortPoint.x,y:escortPoint.y};
  if(expansionMission && missionBuilder && !S.pending.Castle && !unfinishedBase && escorts.length) {
    const lead=escorts.slice().sort((a,b)=>dist(pos(a),escortPoint)-dist(pos(b),escortPoint))[0];
    const point=expansionMission.archerSurvey ? expansionMission.waypoint : dist(pos(lead),escortPoint)<9 ? escortPoint : pos(lead);
    if(point && dist(pos(missionBuilder),point)>3) move(missionBuilder,point);
  }
}
patrolAirRaid(available,u=>u.getTypeName()==='Archer' && !S.flight?.has(id(u)),(u,site,name)=>{
  desired[id(u)]=name;
  available=available.filter(other=>other!==u);
  S.squads[name]={state:'defend',since:now,objective:{x:site.x,y:site.y}};
});
const reserveCount=!attacking && readyArmy.length>=C.reserveMinArmy?Math.floor(readyArmy.length*C.reserveFraction):0;
available.sort((a,b)=>Number(a.getTypeName()==='Catapult')-Number(b.getTypeName()==='Catapult')||
  (S.assignment[id(a)]==='reserve'?-1:0)-(S.assignment[id(b)]==='reserve'?-1:0)||id(a)-id(b));
available.forEach((u,i)=>{desired[id(u)]=i<reserveCount?'reserve':'main';});
S.assignment=desired;
const finishedBases=bases.filter(b=>b.finished);
let front=finishedBases.slice().sort((a,b)=>dist(b,enemyStarts[0]||home)-dist(a,enemyStarts[0]||home)||a.id-b.id).pop()||home;
const defendNetwork=!attacking && finishedBases.length>=4;
if(defendNetwork) {
  // Local guards claim contacts before squads are assigned. Their claim does
  // not mean a mining base is safe enough for the main army to leave.
  let threatened=null,mostPressure=0;
  for(const base of finishedBases) {
    const pressure=base.threats.reduce((sum,e)=>sum+
      (e.seen===now && nearestThreatBase[e.id]===base ? observedPower(e) : 0),0)-base.support;
    if(pressure>mostPressure) {threatened=base;mostPressure=pressure;}
  }
  const travel=b=>finishedBases.reduce((sum,other)=>sum+dist(b,other),0);
  front=threatened || finishedBases.slice().sort((a,b)=>travel(a)-travel(b)||a.id-b.id)[0];
}
let rally=front;
if(readyArmy.length && crowdsRamp(Math.floor(front.x)-4,Math.floor(front.y)-4,9)) {
  // Leave enough open ground for the six-tile gathering radius beyond the ramp.
  if(!S.openRally || S.openRally.base!==front.id || now-S.openRally.time>=15) {
    const origin=reachableFrom(readyArmy[0],front.x,front.y);
    const toward=enemyStarts[0]||front;
    const bearing=Math.atan2(toward.y-front.y,toward.x-front.x);
    S.openRally={base:front.id,time:now};
    if(origin && dist(origin,front)<5) for(const turn of [0,1,-1,2,-2,3,-3,4]) {
      const angle=bearing+turn*Math.PI/4;
      const p={x:Math.round(front.x+9*Math.cos(angle)),y:Math.round(front.y+9*Math.sin(angle))};
      if(p.x<7||p.y<7||p.x>scope.getMapWidth()-7||p.y>scope.getMapHeight()-7||
        !scope.canSeeField(p.x,p.y)||!scope.positionIsPathable(p.x,p.y)||
        crowdsRamp(p.x-4,p.y-4,9)||!scope.isReachable(origin.x,origin.y,p.x,p.y)) continue;
      const length=scope.getGroundDistance(origin.x,origin.y,p.x,p.y);
      if(length>0&&length<=20) { S.openRally.point=p; break; }
    }
  }
  rally=S.openRally.point||front;
}
const outer=finishedBases[3];
let push=S.forwardPush;
const baseInDanger=outer && finishedBases.some(b=>b.id!==outer.id && b.defenseDemand>b.support+totalPower*0.35);
if(push && (outer?.id!==push.base || baseInDanger)) push=S.forwardPush=null;
const travelers=available.filter(u=>desired[id(u)]==='main');
if(push && now>push.until) {
  const review=S.pushReview=reassessForwardPush(travelers,push,rally);
  if(review.continue) {
    push.until=now+90;
    push.reviewed=true;
  } else {
    push=S.forwardPush=null;
    S.nextPushCheck=now+3;
    if(attacking) S.commander.advancing=false;
  }
}
if(push?.reviewed && attacking) S.commander.advancing=true;
if(!push && !attacking && outer && !expansionMission && !baseInDanger && now>=(S.nextPushCheck||0)) {
  S.nextPushCheck=now+3;
  const assessment=compareForwardPush(travelers,rally,outer);
  if(assessment) {
    S.forwardAssessment=assessment;
    if(assessment.choice==='push') {
      push=S.forwardPush={...assessment,index:0,until:now+90};
      S.squads.main={state:'attack',since:now};
    }
  }
}
if(push) {
  const point=push.route[push.index];
  if(travelers.length<8) push=S.forwardPush=null;
  else if(travelers.filter(u=>dist(pos(u),point)<12).length>=travelers.length/2) {
    if(push.index+1<push.route.length) push.index++;
    else push=S.forwardPush=null;
  }
}
function workshopExit(workshop,goal) {
  const center=pos(workshop),key=id(workshop);
  const exits=S.siegeExits || (S.siegeExits={});
  const state=exits[key] || (exits[key]={check:0,atWorkshop:{}});
  if(state.fielded) return state.point;
  // A single failed path to a busy mine is not evidence of a bad spawn
  // side once this Workshop has actually delivered siege into the field.
  for(const u of army) {
    if(u.getTypeName()!=='Catapult') continue;
    const distance=dist(pos(u),center);
    if(distance<6) state.atWorkshop[id(u)]=true;
    if(distance>=10 && state.atWorkshop[id(u)]) state.fielded=true;
  }
  if(state.fielded) return state.point;
  if(now<state.check) return state.point;
  state.check=now+5;
  const nearby=army.filter(u=>u.getTypeName()==='Catapult' && dist(pos(u),center)<6);
  const destination=bases.filter(b=>b.finished && dist(b,center)>12)
    .sort((a,b)=>dist(a,goal)-dist(b,goal)||a.id-b.id)[0];
  if(!nearby.length || !destination) return state.point;
  // Test walkable ground beside the base, not the occupied Castle tile.
  const sample=workers.filter(w=>onWalkableField(w) && dist(pos(w),destination)<10)
    .sort((a,b)=>dist(pos(a),destination)-dist(pos(b),destination)||byId(a,b))[0];
  if(!sample) return state.point;
  const target=pos(sample);
  const walk=p=>scope.getGroundDistanceForType(Math.ceil(p.x),Math.ceil(p.y),Math.ceil(target.x),Math.ceil(target.y),'catapult');
  const usable=p=>walk(p)>=dist(p,target)-3;
  const stuck=nearby.some(u=>!usable(pos(u)));
  if(!stuck) return state.point;
  const toward=Math.atan2(target.y-center.y,target.x-center.x);
  for(const offset of [0,.5,-.5,1,-1,1.5,-1.5,2,-2,2.5,-2.5,Math.PI]){
    const angle=toward+offset;
    const dx=Math.cos(angle),dy=Math.sin(angle);
    const scale=(workshop.getFieldValue('size')/2+1)/Math.max(Math.abs(dx),Math.abs(dy));
    const p={x:Math.round(center.x+dx*scale),y:Math.round(center.y+dy*scale)};
    if(![0,1].every(ix=>[0,1].every(iy=>scope.positionIsPathable(p.x+ix,p.y+iy))) || !usable(p))continue;
    state.point=p;
    return p;
  }
  return state.point;
}
if(S.rebuildLine)rally={x:home.x,y:home.y};
const militaryRally=commitNatural?S.naturalHold:rally;
const rallyOrigin=readyArmy.find(onWalkableField)||workers.find(onWalkableField);
if(rallyOrigin && !S.groupedScout.forward) for(const b of done('Barracks').concat(done('Workshop'))) {
  const key='militaryRally'+id(b);
  // The rally selects which side a trained unit appears on. Keep this
  // Barracks pointed into the pocket even while Wolves are at the wall.
  const covered=b===wallBarracks && !!wall;
  const point=covered ? wall.pocket :{x:Math.floor(militaryRally.x),y:Math.floor(militaryRally.y)};
  if(b.getTypeName()==='Workshop') {
    // A Catapult can fit in a pocket beside production which has no exit
    // wide enough to join its squad. The building rally chooses its spawn side.
    const exit=workshopExit(b,point);
    if(exit) {point.x=exit.x;point.y=exit.y;}
  }
  if(S[key]?.x===point.x && S[key]?.y===point.y) continue;
  const dest=covered ? point : reachableFrom(rallyOrigin,point.x,point.y);
  if(dest && dist(dest,point)<7) { combatOrder('Move',[b],dest); S[key]=point; }
}
S.squads.main=S.squads.main||{state:'gather',since:now};
S.squads.reserve=S.squads.reserve||{state:'gather',since:now};
S.squads.reserve.objective={x:rally.x,y:rally.y};
const mainMembers=readyArmy.filter(u=>desired[id(u)]==='main');
// Units in the same ground area share a path to the same walkable rally approach.
const rallyAreas=new Map();
const reachableMain=mainMembers.filter(u=>{
  const area=scope.getAreaCode(Math.ceil(u.getX()),Math.ceil(u.getY()));
  if(area<0) return false;
  if(!rallyAreas.has(area)) {
    const approach=reachableFrom(u,rally.x,rally.y);
    rallyAreas.set(area,!!approach && dist(approach,rally)<7);
  }
  return rallyAreas.get(area);
});
const gathered=reachableMain.filter(u=>dist(pos(u),rally)<15).length;
const gather=gathered/Math.max(1,reachableMain.length);
if(attacking && gather>=C.gatherFraction) S.commander.advancing=true;
S.launched=!!push || (attacking && S.commander.advancing);
if(S.launched && S.firstAttackAt===undefined) S.firstAttackAt=now;
S.regroup=!push && attacking && !S.commander.advancing;
let enemyTarget=memory.filter(e=>e.building).sort((a,b)=>dist(a,front)-dist(b,front)||a.id-b.id)[0];
if(!enemyTarget && S.launched && mainMembers.length) {
  // After clearing a start location, look for expansions before sweeping the remaining map.
  const origin=enemyStarts[0]||home;
  const sites=enemyStarts.concat(mines.map(pos).sort((a,b)=>dist(a,origin)-dist(b,origin)||a.x-b.x||a.y-b.y));
  const cols=Math.ceil(scope.getMapWidth()/10), rows=Math.ceil(scope.getMapHeight()/10);
  const total=sites.length+cols*rows;
  if(!S.search) S.search={index:0,since:now};
  for(let attempt=0;attempt<8;attempt++) {
    const i=S.search.index, cell=i-sites.length, row=Math.floor(cell/cols);
    const col=row%2 ? cols-1-(cell%cols) : cell%cols;
    const p=i<sites.length ? sites[i] : {x:Math.min(scope.getMapWidth()-2,5+10*col),y:Math.min(scope.getMapHeight()-2,5+10*row)};
    if(!scope.canSeeField(p.x,p.y) && now-S.search.since<65) { enemyTarget=p; break; }
    S.search.index=(i+1)%total; S.search.since=now;
  }
}
enemyTarget=push?.route[push.index]||enemyTarget||enemyStarts[0]||home;
const main=S.squads.main;
if(main.state!=='retreat'||(now-main.since>C.retreatSeconds&&!visible.some(e=>e.damage>0&&mainMembers.some(u=>dist(e,pos(u))<19)))) main.state=S.launched&&!S.regroup?'attack':'gather';
let mainGather=rally;
if (!attacking && !defendNetwork && main.state==='gather' && front.id===S.startingCastleId) {
  const alternatives=bases.filter(b=>b.finished && b.id!==S.startingCastleId);
  alternatives.sort((a,b)=>dist(a,enemyStarts[0]||home)-dist(b,enemyStarts[0]||home)||b.id-a.id);
  mainGather=alternatives[0]||rally;
}
main.objective=main.state==='attack'?{x:enemyTarget.x,y:enemyTarget.y}:{x:mainGather.x,y:mainGather.y};
let predictionBudget=C.maxPredictionsPerUpdate;
const activeNames=threats.map(b=>'defend:'+b.id).concat(['relief','counter','mine-guard','escort','main','reserve'].filter(n=>S.squads[n]));
for(const name of activeNames) {
  const squad=S.squads[name], members=readyArmy.filter(u=>desired[id(u)]===name);
  squad.members=members.map(id);
  if(!members.length) continue;
  // Anchor a marching wave on an actual unit in its largest local group.
  // A mean position can land between two separated groups or across a ramp.
  const advancingWave=name==='main' && S.launched && members.length>=8;
  let center=scope.getCenterOfUnits(members);
  if(advancingWave) {
    let bestCount=0,bestDistance=Infinity;
    const positions=members.map(u=>ownSnapshots[id(u)]);
    for(const anchor of positions) {
      let count=0,total=0;
      for(const other of positions) {
        const distance=dist(anchor,other);
        if(distance<=10) {count++;total+=distance;}
      }
      if(count>bestCount || (count===bestCount && total<bestDistance)) {
        center=anchor;bestCount=count;bestDistance=total;
      }
    }
  }
  const support=name==='escort' && commitNatural ? S.naturalHold : bases.filter(b=>b.finished).sort((a,b)=>dist(a,center)-dist(b,center)||a.id-b.id)[0]||home;
  squad.support={x:support.x,y:support.y};
  const localEnemy=visible.filter(e=>dist(e,center)<19);
  const defensiveState=name==='reserve'?'gather':name==='escort'||name==='counter'?name:'defend';
  let localOwn=observations.filter(u=>(members.some(m=>id(m)===u.id)||militia[u.id]||u.building)&&dist(u,center)<19);
  const attackers=localEnemy.filter(e=>e.damage>0);
  const naturalEscort=name==='escort' && commitNatural;
  const screenMinimum=naturalEscort?2:4;
  const workerScreen=(naturalEscort || name.startsWith('defend:')) &&
    members.filter(u=>u.getTypeName()==='Archer').length>=screenMinimum &&
    localOwn.filter(u=>militia[u.id]&&dist(u,center)<(naturalEscort?7:13)).length>=screenMinimum &&
    attackers.some(e=>e.type==='Wolf') && attackers.every(e=>e.type==='Wolf'||e.type==='Worker');
  squad.workerScreen=workerScreen;
  if(workerScreen && squad.state==='retreat') squad.state=defensiveState;
  if(name!=='main'&&squad.state==='retreat'&&now-squad.since>C.retreatSeconds&&!localEnemy.some(e=>e.damage>0)) {
    squad.state=defensiveState;
  }
  if(localEnemy.some(e=>e.damage>0)&&predictionBudget>0&&now>=(S.nextPrediction[name]||0)) {
    predictionBudget--; S.stats.predictionCalls++;
    // Height changes / blocked samples imply chokepoints the flat model cannot handle.
    const terrainSafe=P.contactTerrainSafe(scope,center,localEnemy);
    const terrain=localEnemy.some(e=>e.type==='Wolf') ? P.groundSteps(scope) : null;
    let prediction=P.evaluate(localOwn,localEnemy,squad.support,C.predictor,terrainSafe,terrain);
    const baseline=prediction.outcomes.find(o=>o.behavior==='hold');
    if(name.startsWith('defend:')&&prediction.trusted&&baseline&&baseline.survival<C.reengageSurvival&&predictionBudget>0) {
      const reinforcements=readyArmy.filter(u=>desired[id(u)]==='reserve'&&dist(pos(u),center)<19)
        .sort((a,b)=>dist(pos(a),center)-dist(pos(b),center)||id(a)-id(b)).slice(0,4);
      if(reinforcements.length) {
        predictionBudget--; S.stats.predictionCalls++;
        const alternative=P.evaluate(localOwn.concat(reinforcements.map(u=>ownSnapshots[id(u)])),localEnemy,squad.support,C.predictor,terrainSafe,terrain);
        const reinforced=alternative.outcomes.find(o=>o.behavior==='hold');
        if(alternative.trusted&&reinforced&&reinforced.survival>baseline.survival+0.05) {
          reinforcements.forEach(u=>{desired[id(u)]=name;members.push(u);});
          squad.members=members.map(id); squad.state='reinforce';
          alternative.assignmentComparison={before:baseline.survival,after:reinforced.survival,added:reinforcements.map(id)};
          prediction=alternative;
        }
      }
    }
    S.predictions[name]=prediction; S.nextPrediction[name]=now+C.predictionInterval;
    const hold=prediction.trusted && prediction.outcomes.find(o=>o.behavior==='hold');
    const enemyPower=localEnemy.reduce((v,u)=>v+P.power(u),0);
    const friendlyPower=localOwn.reduce((v,u)=>v+P.power(u),0);
    const shouldRetreat=prediction.trusted?(prediction.choice==='retreat'&&prediction.actionReliable&&hold.survival<C.retreatSurvival):enemyPower*C.defenseMargin>friendlyPower;
    if(workerScreen) { squad.state=defensiveState; squad.reason='fire behind nearby worker screen'; }
    else if(shouldRetreat) { squad.state='retreat'; squad.since=now; squad.reason=prediction.trusted?'forecast losses':'conservative unsupported-fight fallback'; }
    else if(squad.state==='retreat'&&now-squad.since>C.retreatSeconds&&(!hold||hold.survival>=C.reengageSurvival)) squad.state=name==='main'?(S.launched&&!S.regroup?'attack':'gather'):defensiveState;
    else if(squad.state!=='retreat') squad.reason=prediction.trusted?'forecast '+prediction.choice:'hold near support; model uncertain';
  }
  if(squad.state==='retreat') squad.objective=squad.support;
  // New units travel to the squad before participating in its local micro.
  squad.reinforcing=members.filter(u=>squad.state==='attack'&&dist(pos(u),center)>14&&
    (advancingWave || (u.getX()-center.x)*(squad.objective.x-center.x)+(u.getY()-center.y)*(squad.objective.y-center.y)<0)).map(id);
  for(const u of members) {
    const a=ownSnapshots[id(u)];
    if((postOpening || !S.beastContact) && u.getTypeId()==='gatlinggun' && (squad.state==='retreat' && dist(a,squad.support)>7 ||
       (name==='main' && squad.state==='gather' && dist(a,squad.objective)>13 &&
        !bases.some(b=>dist(a,b)<12) && visible.some(e=>!e.building && e.damage>0 && dist(e,a)<14)))){
      const point=reachableFrom(u,squad.objective.x,squad.objective.y);
      if(point){
        delete S.orders[a.id];
        scope.factionGame.order('Move',[u],point);
        returningGuns.add(a.id);
        continue;
      }
    }
    if(name==='relief' && dist(a,reliefBase)>12) {move(u,reliefBase,'AMove');continue;}
    if(S.regroup && name==='main' && dist(a,rally)>13) { move(u,rally); continue; }
    // Once at the fallback point, fire from cover instead of repeatedly walking into the Castle.
    const marchingToNatural=commitNatural && name==='escort';
    if(squad.state==='retreat' && dist(a,squad.support)>7 && !marchingToNatural) { move(u,squad.support); continue; }
    if(squad.reinforcing.includes(id(u))) { move(u,center); continue; }
    const enemies=visible.filter(e=>dist(e,a)<a.range+6);
    const target=P.target(a,enemies,observations);
    const close=enemies.filter(e=>e.damage>0).sort((x,y)=>dist(x,a)-dist(y,a)||x.id-y.id)[0];
    if(a.type==='Archer'&&a.ready>8&&enemies.some(e=>e.splash>0)&&
        observations.some(f=>f.id!==a.id&&!f.building&&dist(a,f)<1.1)&&close) {
      const d=Math.max(0.1,dist(a,close)),sign=a.id%2?1:-1;
      move(u,{x:a.x+(close.y-a.y)/d*sign*1.5,y:a.y-(close.x-a.x)/d*sign*1.5});continue;
    }
    const step=defensiveStep(a,close,enemies,localOwn.filter(w=>militia[w.id]),workerScreen,marchingToNatural);
    if(step) { move(u,step); continue; }
    const prediction=S.predictions[name];
    const hasCloseThreat=enemies.some(e=>e.damage>0&&P.edge(a,e)<=Math.max(e.range,a.range)+1.5);
    const canApproach=!prediction||!hasCloseThreat||(prediction.trusted&&(prediction.actionReliable ?
      prediction.choice==='approach' : squad.state==='attack'&&!enemies.some(e=>e.building&&e.damage>0&&P.edge(a,e)<=e.range+1)));
    const sharedWolf=marchingToNatural && a.type==='Archer' && workerDefense?.pulled>0 &&
      enemies.find(e=>e.type==='Wolf' && e.id===workerDefense.target && P.edge(a,e)<=a.range+4 &&
        dist(e,squad.objective)<13 && localOwn.some(w=>militia[w.id]&&dist(w,e)<6));
    if(sharedWolf) {
      const wolf=enemyWrappers.find(e=>id(e)===sharedWolf.id);
      if(wolf) order('Attack',[u],{unit:wolf},2);
    } else if(target&&P.edge(a,target)<=a.range) {
      const wrapper=enemyWrappers.concat(enemyBuildings).find(e=>id(e)===target.id);
      if(wrapper) order('Attack',[u],{unit:wrapper},2);
    } else if(localEnemy.length&&!canApproach&&!(commitNatural && name==='escort' && dist(a,squad.objective)>8)) order('Hold Position',[u],null,3);
    else if(dist(a,squad.objective)>6) move(u,squad.objective,marchingToNatural||['attack','escort','counter'].includes(squad.state)?'AMove':'Move');
    else order('Hold Position',[u],null,3);
  }
}
// A paid Castle has a fixed footprint. Give crossing troops and miners the last
// movement order this update, until the builder establishes the foundation.
if(S.pending.Castle) {
  const p=S.pending.Castle,size=scope.getTypeFieldValue('castle','size');
  for(const a of observations) {
    if(a.id===p.worker || !onFootprint(a,p,size) || !canClearSite(a)) continue;
    const w=byID[a.id],margin=Math.ceil(a.radius)+2;
    const exits=[{x:p.x-1-margin,y:a.y},{x:p.x-1+size+margin,y:a.y},
      {x:a.x,y:p.y-1-margin},{x:a.x,y:p.y-1+size+margin}].sort((l,r)=>dist(a,l)-dist(a,r));
    for(const exit of exits) {
      const dest=reachableFrom(w,exit.x,exit.y);
      if(!dest || onFootprint({...dest,radius:a.radius},p,size)) continue;
      order('Move',[w],dest,1);
      break;
    }
  }
}
// While holding the natural, let Archers cover an engaged squadmate.
const coverOrders=new Set();
function coverArchers(anchor) {
  const archers=army.filter(u=>u.getTypeName()==='Archer' && dist(pos(u),anchor)<=9);
  const contacts=[];
  for(const enemy of enemyWrappers) {
    if(enemy.getTypeName()!=='Wolf') continue;
    const foe=visible.find(e=>e.id===id(enemy));
    const victim=archers.find(u=>id(u)===enemy.getValue('targetUnit')?.id);
    if(victim && P.edge(ownSnapshots[id(victim)],foe)<=foe.range+0.8) contacts.push({enemy,foe,victim});
  }
  contacts.sort((l,r)=>l.victim.getCurrentHP()-r.victim.getCurrentHP() || l.foe.id-r.foe.id);
  for(const {enemy,foe,victim} of contacts) {
    if(coverOrders.has(id(victim))) continue;
    const a=ownSnapshots[id(victim)];
    const guards=archers.filter(g=>g!==victim && !coverOrders.has(id(g)) &&
      !contacts.some(c=>c.victim===g) && P.edge(ownSnapshots[id(g)],foe)<=ownSnapshots[id(g)].range+2.5)
      .sort((l,r)=>dist(pos(l),foe)-dist(pos(r),foe)||id(l)-id(r));
    if(!guards.length) continue;
    const g=guards[0],back=pos(g),guard=ownSnapshots[id(g)];
    function shortStep(unit,score) {
      const start=pos(unit);let best=null,value=score(start);
      for(let dx=-2;dx<=2;dx++) for(let dy=-2;dy<=2;dy++) {
        const p={x:Math.round(start.x)+dx,y:Math.round(start.y)+dy};
        if(dist(p,start)>2.8 || dist(p,anchor)>7 ||
           !scope.positionIsPathable(p.x,p.y) || !scope.isReachable(Math.ceil(start.x),Math.ceil(start.y),p.x,p.y)) continue;
        const candidate=score(p)-0.15*dist(start,p);
        if(candidate>value){best=p;value=candidate;}
      }
      return best;
    }
    if(P.edge(guard,foe)>guard.range) {
      const point=shortStep(g,p=>{
        const gap=dist(p,foe)-foe.radius-guard.radius;
        if(gap<foe.range+1 || visible.some(e=>!e.building && e.damage>0 && dist(e,p)<e.range+e.radius+guard.radius+0.8)) return -Infinity;
        return -Math.max(0,gap-guard.range+0.3);
      });
      if(point){move(g,point);coverOrders.add(id(g));}
    } else {order('Attack',[g],{unit:enemy},1);coverOrders.add(id(g));}
    if(a.ready>2) {
      const point=shortStep(victim,p=>Math.min(3,dist(p,foe))-dist(p,back));
      if(point){move(victim,point);coverOrders.add(id(victim));}
    } else {order('Attack',[victim],{unit:enemy},1);coverOrders.add(id(victim));}
  }
}

if(holdTogether && !expansionMission) {
  const anchor=naturalAnchor;
  coverArchers(anchor);
  for(const u of army) {
    if(coverOrders.has(id(u)) || assetGuards.has(id(u))) continue;
    const a=ownSnapshots[id(u)];
    if(dist(a,anchor)>5) {move(u,anchor);continue;}
    const target=P.target(a,visible.filter(e=>P.edge(a,e)<=a.range && P.edge(a,e)>=a.minRange),observations);
    const victim=target && enemyWrappers.find(e=>id(e)===target.id);
    if(victim) order('Attack',[u],{unit:victim},1);
    else order('Hold Position',[u],null,1);
  }
}
// Give one melee Worker a lane through a ranged ally. Its existing attack order
// remains active while the ally makes a short step away from the contact.
function yieldToScreen() {
  const current=S.screenYield;
  if(current && now<current.until && !coverOrders.has(current.ally) && byID[current.ally]) {
    move(byID[current.ally],current.point);
    return;
  }
  S.screenYield=null;
  if(!naturalAnchor || S.launched) return;
  for(const w of workers) {
    const a=ownSnapshots[id(w)];
    if(w.getCurrentOrderName()!=='Attack' || dist(a,naturalAnchor)>12 ||
       now*20-w.getValue('tickOfLastWeaponFired')<24) continue;
    const enemyId=w.getValue('targetUnit')?.id;
    const enemy=visible.find(e=>e.id===enemyId && e.type==='Wolf');
    if(!enemy) continue;
    const gap=dist(a,enemy);
    if(gap<1.4 || gap>5) continue;
    const dx=(enemy.x-a.x)/gap,dy=(enemy.y-a.y)/gap;
    for(const ally of army) {
      if(coverOrders.has(id(ally))) continue;
      const b=ownSnapshots[id(ally)];
      const along=(b.x-a.x)*dx+(b.y-a.y)*dy;
      const across=Math.abs((b.y-a.y)*dx-(b.x-a.x)*dy);
      if(along<0 || along>gap+0.25 || across>1.25 || dist(a,b)>3.2) continue;
      let best=null,score=-Infinity;
      for(const x of [-2,-1,0,1,2]) for(const y of [-2,-1,0,1,2]) {
        const p={x:Math.round(b.x)+x,y:Math.round(b.y)+y};
        if(dist(p,b)>2.8 || dist(p,b)<0.8 || dist(p,naturalAnchor)>dist(b,naturalAnchor)+0.5 ||
           !scope.positionIsPathable(p.x,p.y) || !scope.isReachable(Math.ceil(b.x),Math.ceil(b.y),p.x,p.y)) continue;
        const lateral=Math.abs((p.y-a.y)*dx-(p.x-a.x)*dy);
        if(lateral<across+0.65 || observations.some(f=>!f.building && f.id!==b.id && dist(p,f)<1)) continue;
        const clearance=Math.min(...visible.filter(e=>e.type==='Wolf').map(e=>dist(p,e)));
        const value=clearance-0.5*dist(p,b);
        if(clearance>=Math.min(3,dist(b,enemy)) && value>score){score=value;best=p;}
      }
      if(best) {
        S.screenYield={worker:a.id,ally:b.id,point:best,until:now+2};
        move(ally,best);
        return;
      }
    }
  }
}
yieldToScreen();
// Form up while the wave is visible, allowing time for the miners to arrive.
const waitingForCover=new Set();
function prepareWolfScreen() {
  if(!naturalAnchor || S.launched || (wolfOpening && !S.is2Den)) return;
  const base=naturalAnchor;
  const wolves=visible.filter(e=>e.type==='Wolf' && dist(e,base)<24);
  const line=army.filter(u=>dist(pos(u),base)<19);
  if(!line.length || wolves.length<4 || wolves.length<line.length) return;
  const front=wolves.reduce((a,b)=>dist(a,base)<=dist(b,base)?a:b);
  const crew=workers.filter(w=>defence.assisting.has(id(w)) && dist(pos(w),base)<13);
  if(!crew.length) return;
  const bows=line.filter(u=>u.getTypeName()==='Archer').map(u=>ownSnapshots[id(u)]);
  if(!bows.length) return;
  const covered=wolves.filter(foe=>bows.some(b=>P.edge(b,foe)<=b.range));
  for(const worker of crew) {
    if(contactMine(worker))continue;
    militia[id(worker)]=true;
    const a=ownSnapshots[id(worker)];
    const victim=covered.slice().sort((l,r)=>dist(a,l)-dist(a,r)||l.id-r.id)[0];
    if(victim) {
      order('Attack',[worker],{unit:enemyWrappers.find(w=>id(w)===victim.id)},1);
    } else {
      // Assemble just in front of a bow. Supersede individual chase orders until
      // a Wolf enters its firing range, including any outstanding mineral walk.
      waitingForCover.add(a.id);
      if(S.mineralScreens) delete S.mineralScreens[a.id];
      const bow=bows.reduce((l,r)=>dist(l,a)<=dist(r,a)?l:r);
      const length=Math.max(1,dist(bow,front));
      const screen={x:bow.x+(front.x-bow.x)/length*2,y:bow.y+(front.y-bow.y)/length*2};
      if(dist(a,screen)>1.3) move(worker,screen);
      else order('Hold Position',[worker],null,1);
    }
  }
  if(S.stats.firstWolfScreen===undefined) S.stats.firstWolfScreen=now;
}
prepareWolfScreen();


// Test a point against the live gap from the enemy to the ranged defender.
function inScreenGap(p,foe,ally) {
  const length=dist(foe,ally);
  if(length<0.8 || length>6) return false;
  const dx=(ally.x-foe.x)/length,dy=(ally.y-foe.y)/length;
  const along=(p.x-foe.x)*dx+(p.y-foe.y)*dy;
  return along>0.12 && along<length-0.12 && along<1.65 &&
    Math.abs((p.x-foe.x)*dy-(p.y-foe.y)*dx)<0.7;
}

function mineralScreen() {
  const plans=S.mineralScreens || (S.mineralScreens={});
  const cooldown=S.screenRest || (S.screenRest={});
  for(const key of Object.keys(cooldown)) if(cooldown[key]<=now) delete cooldown[key];
  const available=w=>!committed[id(w)] && defence.assisting.has(id(w)) && !S.evacuatingWorkers[id(w)] && id(w)!==S.scoutId &&
    !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && (!usedWorkers[id(w)] || defence.assisting.has(id(w)) || militia[id(w)]) &&
    !Object.values(S.repairs).some(r=>r.worker===id(w)) &&
    w.getCurrentHP()>0.55*w.getEffectiveValue('hp');
  // On a funded pull, the mining order first delivers carried gold to a Castle.
  // Leave the mining order in place until the delivery, even if the pull changes.
  const deliveries=S.screenDeliveries || (S.screenDeliveries={});
  for(const key of Object.keys(deliveries)) if(!byID[key]) delete deliveries[key];
  const depositing=new Set();
  for(const w of workers) {
    const wid=id(w);
    if(!available(w) || !(militia[wid] || defence.assisting.has(wid) || deliveries[wid])) {
      delete deliveries[wid];continue;
    }
    if(!w.getValue('carriedGoldAmount')) {delete deliveries[wid];continue;}
    const castle=bases.filter(b=>b.finished && b.mine).sort((a,b)=>dist(pos(w),a)-dist(pos(w),b)||a.id-b.id)[0];
    if(!castle) continue;
    deliveries[wid]=true;
    depositing.add(wid);
    scope.order('Mine',[w],{unit:castle.mine});
  }
  const threats=enemyWrappers.filter(e=>!ownSnapshots[id(e)] && visible.some(v=>v.id===id(e)&&!v.flying&&!v.building&&v.damage>0&&v.range<3));
  for(const key of Object.keys(plans)) {
    if(depositing.has(+key) || !byID[key] || !available(byID[key]) || plans[key].until<=now ||
       !threats.some(e=>id(e)===plans[key].foe) || !byID[plans[key].ally]) delete plans[key];
  }
  if(!threats.length || !army.length) return;
  let stageBudget=3;
  // Only search after the direct walk fails. Project a nearby staging tile
  // backwards from the desired gap along a mine ray, then time both legs.
  function findStagedWalk(w,p,pairs) {
    const speed=ownSnapshots[id(w)].speed;
    if(speed<=0) return null;
    const closePairs=pairs.slice().sort((a,b)=>dist(p,a.foe)-dist(p,b.foe) ||
      dist(a.foe,a.back)-dist(b.foe,b.back)).slice(0,3);
    let best=null,bestETA=Infinity;
    for(const {e,foe,ally,back} of closePairs) {
      const gap=dist(foe,back);
      if(gap<0.8) continue;
      const offset=Math.min(1,gap/2)/gap;
      const point={x:foe.x+(back.x-foe.x)*offset,y:foe.y+(back.y-foe.y)*offset};
      if(Object.values(plans).some(other=>dist(other.point,point)<0.7)) continue;
      const ranked=mines.filter(mineAvailable).map(m=>{
        const q=pos(m),len=dist(point,q),dx=(q.x-point.x)/len,dy=(q.y-point.y)/len;
        return {m,dx,dy,len,side:Math.abs((p.x-point.x)*dy-(p.y-point.y)*dx)};
      }).filter(r=>r.len>3).sort((a,b)=>a.side-b.side||id(a.m)-id(b.m)).slice(0,4);
      for(const {m,dx,dy} of ranked) for(const backstep of [1.5,3]) {
        const stage={x:Math.round(point.x-dx*backstep),y:Math.round(point.y-dy*backstep)};
        const walk=dist(p,stage),second=dist(stage,point);
        const eta=(walk+second)/speed+0.2;
        if(walk<0.6 || walk>3.5 || eta>bestETA || eta>3.5 || eta-dist(p,point)/speed>1.5) continue;
        // Reject the rounded tile when its actual ray would miss the gap.
        const projection=(point.x-stage.x)*dx+(point.y-stage.y)*dy;
        if(projection<=0 || !inScreenGap({x:stage.x+projection*dx,y:stage.y+projection*dy},foe,back)) continue;
        const clear=(from,to)=>{
          const count=Math.ceil(dist(from,to)*2);
          for(let i=1;i<=count;i++) {
            const x=Math.ceil(from.x+(to.x-from.x)*i/count),y=Math.ceil(from.y+(to.y-from.y)*i/count);
            if(!scope.positionIsPathable(x,y)) return false;
          }
          return true;
        };
        if(!clear(p,stage) || !clear(stage,point) || !scope.isReachable(Math.ceil(p.x),Math.ceil(p.y),stage.x,stage.y)) continue;
        const edge=reachableFrom(w,m.getX(),m.getY());
        if(!edge || dist(edge,pos(m))>4) continue;
        bestETA=eta;
        best={mine:id(m),foe:id(e),ally:id(ally),point,stage,staged:true,until:now+eta+0.5};
      }
    }
    return best;
  }

  for(const w of workers) {
    const wid=id(w),p=pos(w);
    if(waitingForCover.has(wid) || depositing.has(wid) || !available(w) || cooldown[wid] || !militia[wid] && !defence.assisting.has(wid)) continue;
    let plan=plans[wid];
    if(!plan) {
      if(w.getValue('carriedGoldAmount') || Object.values(plans).filter(p=>!p.leader).length>=4 || now*20-w.getValue('tickOfLastWeaponFired')<20) continue;
      let bestScore=Infinity;
      const pairs=[];
      for(const e of threats) {
        const foe=pos(e);
        if(dist(p,foe)>7 || dist(p,foe)<1.25) continue;
        for(const ally of army) {
          const back=pos(ally);
          if(dist(back,foe)>6 || inScreenGap(p,foe,back)) continue;
          pairs.push({e,foe,ally,back});
        }
      }
      if(!pairs.length) continue;
      // The AI API supplies reachability, not a preview of the mining path.
      // Compare short, terrain-clear approaches; the live position controls the handoff.
      for(const m of mines) {
        if(!mineAvailable(m)) continue;
        const mine=pos(m),length=dist(p,mine);
        if(length<3) continue;
        const dx=(mine.x-p.x)/length,dy=(mine.y-p.y)/length;
        for(let step=0.5;step<=Math.min(7,length-2);step+=0.5) {
          const q={x:p.x+step*dx,y:p.y+step*dy};
          if(!scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y))) break;
          for(const pair of pairs) {
            if(!inScreenGap(q,pair.foe,pair.back)) continue;
            const score=step+dist(q,pair.foe)*0.25;
            if(score>=bestScore || Object.values(plans).some(other=>dist(other.point,q)<0.7)) continue;
            const edge=reachableFrom(w,mine.x,mine.y);
            if(!edge || dist(edge,mine)>4) continue;
            bestScore=score;
            plan={mine:id(m),foe:id(pair.e),ally:id(pair.ally),point:q,until:now+2.5};
          }
        }
      }
      if(!plan && stageBudget>0) {
        stageBudget--;
        S.stats.stageSearches=(S.stats.stageSearches||0)+1;
        plan=findStagedWalk(w,p,pairs);
        if(plan) S.stats.stageChosen=(S.stats.stageChosen||0)+1;
      }
      if(!plan) continue;
      plans[wid]=plan;
      // Bring the adjacent pack on the same click, including nearby miners.
      for(const other of workers) {
        const key=id(other);
        if(!contactMine(other) && !waitingForCover.has(key) && !plan.staged && !other.getValue('carriedGoldAmount') && !plans[key] && !cooldown[key] && available(other) && dist(p,pos(other))<=3) {
          plans[key]={...plan,leader:wid,until:plan.until+(other.getValue('carriedGoldAmount')?1:0)};
        }
      }
    }
  }
  // Dispatch after recruiting so even Workers earlier in ID order leave together.
  for(const w of workers) {
    const wid=id(w),plan=plans[wid];
    if(plan && contactMine(w)){delete plans[wid];continue;}
    if(!plan) continue;
    const mine=mines.find(m=>id(m)===plan.mine);
    const foe=threats.find(e=>id(e)===plan.foe), ally=byID[plan.ally];
    if(!mine || !foe || !ally) continue;
    function check() {
      if(plans[wid]!==plan) return true;
      const t=scope.getCurrentGameTimeInSec(),a=pos(w),e=pos(foe),b=pos(ally);
      if(!w.getValue('isAlive') || !foe.getValue('isAlive') || !ally.getValue('isAlive') ||
         !scope.canSeeField(e.x,e.y) || w.getCurrentHP()<=0.55*w.getEffectiveValue('hp') ||
         (!plan.leader && w.getValue('carriedGoldAmount')) || dist(e,b)>6) {
        if(w.getCurrentOrderName()==='Mine' || plan.stage && w.getCurrentOrderName()==='Move') scope.order('Stop',[w]);
        delete plans[wid];cooldown[wid]=t+1;return true;
      }
      if(t>=plan.until) {
        // Resume screening at a defended expansion when the Wolf still targets the bow.
        const guarding=foe.getValue('targetUnit')?.id===id(ally) &&
          bases.some(base=>base.id!==S.startingCastleId && dist(base,b)<14);
        if(guarding && screenArchers(w,e).length) order('Attack',[w],{unit:foe},1);
        else if(guarding) scope.order('AMove',[w],e);
        else if(w.getCurrentOrderName()==='Mine' || plan.stage && w.getCurrentOrderName()==='Move') scope.order('Stop',[w]);
        delete plans[wid];cooldown[wid]=t+1;return true;
      }
      if(inScreenGap(a,e,b)) {
        if(screenArchers(w).length)scope.order('Hold Position',[w]); else scope.order('AMove',[w],a);
        if(plan.staged && !plan.stage) S.stats.stageInserted=(S.stats.stageInserted||0)+1;
        S.screenInsertions=(S.screenInsertions||0)+1;
        delete plans[wid];cooldown[wid]=t+2;return true;
      }
      if(plan.stage && dist(a,plan.stage)<0.7) {
        delete plan.stage;
        scope.order('Mine',[w],{unit:mine});
        S.stats.stageReached=(S.stats.stageReached||0)+1;
      }
      return false;
    }
    if(check()) continue;
    if(plan.stage) move(w,plan.stage);
    else scope.order('Mine',[w],{unit:mine});
    // Nine checks finish before the next normal AI update; no callback chain.
    for(let ms=100;ms<=900;ms+=100) scope.setTimeout(check,ms);
  }
}
mineralScreen();

// A faster simulation-timed micro pass runs the same policy with fresh visibility,
// but macro and prediction remain once per normal update (no callback chains).
if(!S.fastScheduled) {
  S.fastScheduled=true;
  scope.setTimeout(function(){
    S.fastScheduled=false;
    const t=scope.getCurrentGameTimeInSec();
    const friends=scope.getUnits({player:me}).sort(byId);
    const enemies=scope.getUnits({enemyOf:me}).filter(u=>visibleEnemy(u,Math.round(t*20))).sort(byId);
    const fs=friends.map(u=>P.snapshot(u,t)), es=enemies.map(u=>P.snapshot(u,t));
    for(const u of friends) {
      if(forwardMembers.has(id(u))||S.wallSeats[id(u)]||!['Archer','Catapult'].includes(u.getTypeName())||id(u)===S.scoutId||S.guardTargets[id(u)]) continue;
      if(u.getCurrentOrderName()==='Move') continue;
      const q=S.squads[S.assignment[id(u)]];
      if(!q||(q.state==='retreat'&&dist(pos(u),q.support)>7&&!(S.assignment[id(u)]==='escort'&&t<S.naturalHold?.until))) continue;
      const a=fs.find(x=>x.id===id(u)), target=P.target(a,es.filter(e=>dist(a,e)<a.range+2),fs);
      const close=es.filter(e=>e.damage>0).sort((x,y)=>dist(x,a)-dist(y,a)||x.id-y.id)[0];
      if(close&&((a.minRange&&P.edge(a,close)<a.minRange+1)||(a.type==='Archer'&&P.edge(a,close)<2&&a.ready>8))) continue;
      if(target&&P.edge(a,target)<=a.range) {
        const w=enemies.find(e=>id(e)===target.id);
        if(w) combatOrder('Attack',[u],{unit:w});
      }
    }
  },C.microMilliseconds);
}
// Keep sight over the chosen mine when an arriving escort loses the building area.
if(expansionMission && bases.length<expansionMission.number && !S.pending.Castle && !S.launched && !attacking){
  const m=expansionMission, size=scope.getTypeFieldValue('castle','size');
  const dir=Math.atan2(home.y-m.y,home.x-m.x);
  let found=false;
  for(let i=0;i<160 && !found;i++){
    const k=i%32,t=dir+Math.ceil(k/2)*(k%2?1:-1)*Math.PI/16,r=9+Math.floor(i/32);
    const x=Math.round(m.x+r*Math.cos(t)-size/2),y=Math.round(m.y+r*Math.sin(t)-size/2);
    if(x<2||y<2||x+size>=scope.getMapWidth()||y+size>=scope.getMapHeight())continue;
    if(scope.getHeightLevel(x-1+size/2,y-1+size/2)!==scope.getHeightLevel(m.x,m.y))continue;
    if(scope.canSeeField(x,y)&&scope.canSeeField(x+size-1,y)&&scope.canSeeField(x,y+size-1)&&scope.canSeeField(x+size-1,y+size-1)&&!crowdsRamp(x,y,size))found=true;
  }
  if(!S.escortCoverage || S.escortCoverage.mine!==m.mine)S.escortCoverage={mine:m.mine};
  if(found)S.escortCoverage.hadSight=true;
  if(!found && S.escortCoverage.hadSight)S.escortCoverage.restore=true;
}else delete S.escortCoverage;
// Keep the builder covered and use a spare escort to expose the approach from the far side.
if(expansionMission && !S.pending.Castle && bases.length<expansionMission.number && !attacking && !S.launched){
  const m=expansionMission;
  const group=army.filter(u=>u.getTypeName()==='Archer' && S.assignment[id(u)]==='escort').sort(byId);
  const rear=bases.slice().sort((a,b)=>dist(a,m)-dist(b,m))[0]||home;
  if(S.escortCoverage?.restore && group.length>=2 && missionBuilder){
    const cover=group.slice().sort((a,b)=>dist(pos(a),pos(missionBuilder))-dist(pos(b),pos(missionBuilder))||byId(a,b))[0];
    const bow=group.find(u=>u!==cover);
    const dx=m.x-rear.x,dy=m.y-rear.y,len=Math.max(1,Math.hypot(dx,dy));
    const direction=Math.atan2(dy,dx);
    const options=[0,Math.PI/3,-Math.PI/3,Math.PI/2,-Math.PI/2].map(a=>{
      const x=m.x+8*Math.cos(direction+a),y=m.y+8*Math.sin(direction+a);
      const q=reachableFrom(bow,x,y);
      if(!q || dist(q,{x,y})>3 || scope.getHeightLevel(q.x,q.y)!==scope.getHeightLevel(m.x,m.y))return null;
      const separation=dist(q,pos(cover));
      const sight=[[-2,-2],[2,2],[-2,2],[2,-2]].filter(([i,j])=>!scope.canSeeField(q.x+i,q.y+j)).length;
      return {q,value:sight+Math.min(12,separation)*.2-dist(pos(bow),q)*.12};
    }).filter(Boolean).sort((a,b)=>b.value-a.value);
    if(options.length && !visible.some(e=>e.damage>0 && dist(e,pos(bow))<7) && dist(pos(bow),options[0].q)>2)combatOrder('AMove',[bow],options[0].q);
  }
}
// Use one spare escort to inspect a footprint the Castle planner could not see.
if(expansionMission && missionBuilder && !S.pending.Castle && !S.launched && !attacking &&
   bases.length<expansionMission.number && dist(pos(missionBuilder),expansionMission)<8 &&
   blocking==='no visible safe reachable site / builder for Castle' && foggedPads.size){
  const mission=expansionMission;
  if(S.padSurvey?.mine!==mission.mine)S.padSurvey={mine:mission.mine,since:now};
  const survey=S.padSurvey;
  const escorts=army.filter(u=>u.getTypeName()==='Archer' && S.assignment[id(u)]==='escort')
    .sort((a,b)=>dist(pos(a),pos(missionBuilder))-dist(pos(b),pos(missionBuilder)) || byId(a,b));
  if(now-survey.since>=4 && escorts.length>=2){
    const bow=escorts.find((u,i)=>i>0 && id(u)===survey.bow) || escorts[1];
    const p=pos(bow);
    if(!visible.some(e=>e.damage>0 && (!e.building || e.range>0) && P.edge(ownSnapshots[id(bow)],e)<Math.max(4,e.range+1))){
      const pads=[...foggedPads.values()];
      if(!survey.point || now>=survey.until || dist(p,survey.point)<1.2){
        const ranked=pads.map(q=>{
          const covered=pads.filter(other=>dist(other,q)<4).length;
          return {q,value:covered/(4+dist(p,q))};
        }).sort((l,r)=>r.value-l.value);
        survey.point=null;
        for(const {q} of ranked){
          const dest=reachableFrom(bow,q.x,q.y);
          if(dest && dist(dest,q)<3 && dist(p,dest)>1.2){
            survey.point=dest;survey.until=now+4;break;
          }
        }
      }
      if(survey.point){survey.bow=id(bow);combatOrder('AMove',[bow],survey.point);}
    }else delete survey.bow;
  }
}else delete S.padSurvey;
if(!S.launched && !attacking && visible.some(e=>e.type==='Wolf' && bases.some(b=>dist(e,b)<22))){
  function defendWithBows(){
    const time=scope.getCurrentGameTimeInSec();
    let enemies=scope.getUnits({enemyOf:me,type:'Wolf'}).filter(u=>visibleEnemy(u,Math.round(time*20))).sort(byId);

    if(!lightWolfWall)enemies=enemies.filter(e=>!defence.confirmedContacts.has(id(e)));
    if(!enemies.some(e=>bases.some(b=>dist(pos(e),b)<22)))return;
    const friendly=scope.getUnits({player:me}).sort(byId);
    const bows=friendly.filter(u=>u.getTypeName()==='Archer' && !mainRaiderGuards.has(id(u)));
    const miners=friendly.filter(u=>u.getTypeName()==='Worker' && !committed[id(u)] && canScreenWolf(id(u)));
    const distance=(a,b)=>dist(pos(a),pos(b));
    function attack(u,target){
      if(!blockWorkerPursuit(u,'Attack',{unit:target}) && (u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==id(target))) combatOrder('Attack',[u],{unit:target});
    }
    const enemy=enemyStarts[0];
    const sites=bases.filter(b=>b.mine);
    const anchor=sites.slice().sort((a,b)=>{
      const danger=v=>enemies.filter(e=>dist(pos(e),v)<19).length;
      return danger(b)-danger(a)||dist(a,enemy)-dist(b,enemy);
    })[0]||home;
    const focus=anchor;
    const fights=enemies.map(e=>({e,miners:miners.filter(w=>distance(w,e)<4.5),wolves:enemies.filter(f=>distance(f,e)<6)}))
      .filter(t=>t.miners.length).sort((a,b)=>(b.miners.length+2*b.wolves.length)-(a.miners.length+2*a.wolves.length)||byId(a.e,b.e));
    const battle=fights[0];
    const mission=S.expansionMission;
    const escort=!independentNatural && mission && sites.length<mission.number && bows.slice().sort((a,b)=>dist(pos(a),mission)-dist(pos(b),mission)||byId(a,b))[0];
    for(const bow of bows){
      const wallDefender=lightWolfWall && screenBows.some(u=>id(u)===id(bow));
      if((S.wallSeats[id(bow)] && !wallDefender) || id(bow)===S.scoutId || !bases.some(b=>dist(pos(bow),b)<23))continue;
      // A wall post sets the firing position. A Wolf closing on the Archer
      // takes priority until the Archer has room to fire from cover again.
      if(wallDefender && !enemies.some(e=>distance(bow,e)<3.5 ||
        (e.getValue('targetUnit')?.id===id(bow) && distance(bow,e)<5.8)))continue;
      if(S.padSurvey?.bow===id(bow) && !enemies.some(e=>distance(bow,e)<6))continue;
      if(bow===escort && !enemies.some(e=>distance(bow,e)<5.8 || dist(pos(e),mission)<7)){
        const q=reachableFrom(bow,mission.x,mission.y);
        if(q && dist(pos(bow),q)>4)combatOrder('AMove',[bow],q);
        continue;
      }
      if(!enemies.length){
        const q=reachableFrom(bow,focus.x,focus.y);
        if(q && dist(pos(bow),q)>3) combatOrder('AMove',[bow],q);
        continue;
      }
      const p=pos(bow),wolves=enemies.slice().sort((a,b)=>distance(bow,a)-distance(bow,b)||id(a)-id(b));
      const near=wolves[0],gap=distance(bow,near),ready=P.snapshot(bow,time).ready;
      const targets=wolves.filter(e=>distance(bow,e)<=5.8).sort((a,b)=>a.getCurrentHP()-b.getCurrentHP()||id(a)-id(b));
      if(targets.length && ready<=2){attack(bow,targets[0]);continue;}
      if(!wallDefender && battle && distance(bow,battle.e)>5.6 && gap>4 && ready<=3){
        const screen=battle.miners.reduce((c,w)=>({x:c.x+w.getX()/battle.miners.length,y:c.y+w.getY()/battle.miners.length}),{x:0,y:0});
        const dx=screen.x-battle.e.getX(),dy=screen.y-battle.e.getY(),len=Math.max(1,Math.hypot(dx,dy));
        const point=reachableFrom(bow,screen.x+2*dx/len,screen.y+2*dy/len);
        if(point)combatOrder('Move',[bow],point);continue;
      }
      if(gap>5.8 && dist(pos(near),anchor)>10){
        const safe=reachableFrom(bow,anchor.x,anchor.y);
        if(safe && dist(p,safe)>3)combatOrder('AMove',[bow],safe);
        else if(bow.getCurrentOrderName()!=='Hold Position')combatOrder('Hold Position',[bow]);
        continue;
      }
      if(gap<5.8 && (wallDefender || near.getValue('targetUnit')?.id===id(bow) || gap<3)){
        const dir=Math.atan2(p.y-near.getY(),p.x-near.getX());
        let best=null;
        for(const offset of [0,0.65,-0.65,1.3,-1.3,1.95,-1.95,3.14]){
          const q={x:Math.round(p.x+4*Math.cos(dir+offset)),y:Math.round(p.y+4*Math.sin(dir+offset))};
          if(!scope.positionIsPathable(q.x,q.y)||!scope.isReachable(Math.ceil(p.x),Math.ceil(p.y),q.x,q.y))continue;
          if(scope.getGroundDistance(Math.ceil(p.x),Math.ceil(p.y),q.x,q.y)>6)continue;
          const clearance=Math.min(...wolves.slice(0,5).map(e=>dist(pos(e),q)));
          const support=Math.min(16,...miners.map(w=>dist(pos(w),q)));
          const hx=q.x-near.getX(),hy=q.y-near.getY(),length=hx*hx+hy*hy||1;
          const blocking=miners.filter(w=>{
            const fraction=((w.getX()-near.getX())*hx+(w.getY()-near.getY())*hy)/length;
            if(fraction<0 || fraction>1.1)return false;
            return Math.hypot(w.getX()-near.getX()-fraction*hx,w.getY()-near.getY()-fraction*hy)<1.8;
          }).length;
          const score=Math.min(8,clearance)-.55*support+1.6*Math.min(3,blocking);
          if(!best||score>best.score)best={q,score};
        }
        if(best)combatOrder('Move',[bow],best.q);
      }else attack(bow,near);
    }
    if(lightWolfWall)return; // The wall routine already staffed its Worker guard.
    enemies=enemies.filter(e=>!defence.coveredContacts.has(id(e)));
    if(!enemies.length)return;
    const retainedMiner=w=>!defence.assisting.has(id(w)) && defence.miningLines.some(point=>dist(pos(w),point)<14);
    // Orders take effect next tick. A newly assigned builder can still show
    // its old Mine or Attack order during this immediate micro pass.
    const towerBuilders=new Set();
    if(S.is2Den){
      if(S.pending.Watchtower)towerBuilders.add(S.pending.Watchtower.worker);
      for(const tower of typed('Watchtower'))if(isTwoDenTower(tower) && tower.isUnderConstruction())
        towerBuilders.add(S.repairs[id(tower)]?.worker);
    }
    const guards=new Map();
    if(enemies.length>=4){
      for(const bow of bows){
        const foe=enemies.slice().sort((a,b)=>distance(bow,a)-distance(bow,b)||byId(a,b))[0];
        const gap=distance(bow,foe);
        if(gap<4 || gap>15)continue;
        const q={x:bow.getX()+2*(foe.getX()-bow.getX())/gap,y:bow.getY()+2*(foe.getY()-bow.getY())/gap};
        const w=miners.filter(w=>!towerBuilders.has(id(w)) && !retainedMiner(w) && !guards.has(id(w)) && w.getCurrentHP()>.7*w.getEffectiveValue('hp') &&
          !Object.values(S.buildingRepairers||{}).includes(id(w)) && id(w)!==S.expansionMission?.builder && id(w)!==S.pending.Castle?.worker &&
          !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && distance(w,bow)<10)
          .sort((a,b)=>dist(pos(a),q)-dist(pos(b),q)||byId(a,b))[0];
        if(w)guards.set(id(w),q);
      }
    }
    for(const w of miners){
      if(towerBuilders.has(id(w)) || retainedMiner(w) || contactMine(w))continue;
      if(w.getCurrentOrderName()==="Mine" && !enemies.some(e=>distance(w,e)<3 || (e.getValue("targetUnit")?.id===id(w) && distance(w,e)<5)))continue;
      if(Object.values(S.buildingRepairers||{}).includes(id(w)) || id(w)===S.expansionMission?.builder || S.pending.Castle?.worker===id(w) || /^Build |^Repair$/.test(w.getCurrentOrderName()||''))continue;
      const near=enemies.slice().sort((a,b)=>distance(w,a)-distance(w,b)||id(a)-id(b))[0];
      if(guards.has(id(w)) && distance(w,near)>3){
        const q=guards.get(id(w)),step=reachableFrom(w,q.x,q.y);
        if(step && dist(pos(w),step)>1.2)scope.order('Move',[w],step);
        continue;
      }
      const local=miners.filter(m=>distance(m,near)<6);
      const gap=distance(w,near);
      if(gap<5.2 && local.length>=2){
        const tick=Math.round(time*20);
        const wait=w.getEffectiveValue('weaponCooldown')-(tick-w.getValue('tickOfLastWeaponFired'));
        const reach=enemies.filter(e=>distance(w,e)<1.35);
        if(reach.length && wait<=7){
          const v=reach.sort((a,b)=>a.getCurrentHP()-b.getCurrentHP()||byId(a,b))[0];
          attack(w,v);continue;
        }
        if(wait>7 && gap>1.1){
          const wx=w.getX(),wy=w.getY(),vx=near.getX()-wx,vy=near.getY()-wy;
          const mine=bases.filter(b=>b.finished&&b.mine).map(b=>b.mine).find(m=>{
            const dx=m.getX()-wx,dy=m.getY()-wy;
            return (dx*vx+dy*vy)/(Math.hypot(dx,dy)*gap||1)>.65;
          });
          if(mine){scope.order('Mine',[w],{unit:mine});continue;}
        }
      }
      if(gap<5 && local.length>=2 && w.getCurrentHP()>w.getEffectiveValue('hp')*.45){
        attack(w,near);
      }else if(gap<4 && near.getValue('targetUnit')?.id===id(w)){
        const safe=bases.filter(b=>b.finished && b.mine).sort((a,b)=>dist(pos(b.mine),pos(near))-dist(pos(a.mine),pos(near))||a.id-b.id)[0];
        if(safe && w.getCurrentOrderName()!=='Mine')scope.order('Mine',[w],{unit:safe.mine});
      }else if(gap>6 && w.getCurrentOrderName()==='Attack'){
        const site=bases.find(b=>b.id===S.jobs[id(w)]) || bases[0];
        if(site?.mine)scope.order('Mine',[w],{unit:site.mine});
      }
    }
  }
  defendWithBows();
  for(const delay of [200,400,600,800])scope.setTimeout(defendWithBows,delay);
}
// Cover a withdrawing ally. Fire a ready shot during a short move, then resume its destination.
if(visible.some(e=>!e.building && e.range>2 && e.damage>0)){
  function coverWithdrawal(){
    const t=scope.getCurrentGameTimeInSec(),tick=Math.round(t*20);
    const enemies=scope.getUnits({enemyOf:me}).filter(u=>visibleEnemy(u,tick)).map(u=>({u,s:P.snapshot(u,t)}));
    const byTarget=new Map();
    for(const e of enemies){
      if(e.s.damage<=0 || e.s.range<=2 || !e.s.targetId)continue;
      if(!byTarget.has(e.s.targetId))byTarget.set(e.s.targetId,[]);
      byTarget.get(e.s.targetId).push(e);
    }
    for(const bow of scope.getUnits({player:me,type:'Archer'}).sort(byId)){
      const a=P.snapshot(bow,t);
      if(S.wallSeats[a.id] || a.id===S.scoutId || a.ready>2 || a.windup || bow.getCurrentOrderName()==='Attack')continue;
      const options=enemies.filter(e=>e.s.range>2 && byTarget.has(e.s.targetId) && ownSnapshots[e.s.targetId] && P.edge(a,e.s)<=a.range && P.edge(e.s,ownSnapshots[e.s.targetId])<=e.s.range+1);
      if(!options.length)continue;
      const direct=byTarget.get(a.id)||[];
      if(direct.length && direct.reduce((sum,e)=>sum+e.s.damage,0)*2>=a.hp)continue;
      const target=options.sort((l,r)=>l.s.hp-r.s.hp || P.edge(a,l.s)-P.edge(a,r.s)||byId(l.u,r.u))[0];
      combatOrder('Attack',[bow],{unit:target.u});
    }
  }
  coverWithdrawal();
  for(const delay of [250,500,750])scope.setTimeout(coverWithdrawal,delay);
}
// Cover the Castle with local Archers counted by the relief forecast.
if(!S.launched && !attacking && S.relief && !S.relief.units.length){
  const base=bases.find(b=>b.id===S.relief.base && b.finished);
  const hitters=base && visible.filter(e=>e.targetId===base.id && !e.building && e.damage>0 && P.edge(e,ownSnapshots[base.id])<=e.range+.75);
  if(hitters?.length){
    const line=army.filter(u=>u.getTypeName()==='Archer' && id(u)!==S.scoutId && dist(pos(u),base)<15);
    for(const bow of line){
      const a=ownSnapshots[id(bow)];
      const foe=hitters.slice().sort((l,r)=>Number(P.edge(a,r)<=a.range)-Number(P.edge(a,l)<=a.range)||P.edge(a,l)-P.edge(a,r)||l.hp-r.hp)[0];
      const target=enemyWrappers.find(u=>id(u)===foe.id);
      if(!S.wallSeats[id(bow)] && target && P.edge(a,foe)<=a.range+3 && (bow.getCurrentOrderName()!=='Attack' || a.targetId!==foe.id)){
        combatOrder('Attack',[bow],{unit:target});
        delete S.orders[a.id];
      }
    }
  }
}
// Enforce the same support boundary at dispatch and while an accepted target moves.
// The miners at a covered line keep their mining assignment through a Wolf probe.
function contactMine(w,selfDefense=false){
  if(S.launched || !w || committed[id(w)] || w.getTypeName()!=='Worker')return null;
  const wid=id(w),job=S.contactFighters?.[wid],a=pos(w),action=w.getCurrentOrderName()||'';
  if(/^Build |^Repair$/.test(action) || wid===S.scoutId || wid===S.expansionMission?.builder ||
     Object.values(S.pending).some(p=>p.worker===wid) || Object.values(S.repairs).some(p=>p.worker===wid))return null;
  const mineID=job?.mine || S.jobMines[wid] || (action==='Mine' && w.getValue('targetUnit')?.id);
  const base=bases.find(b=>b.finished && b.mine && id(b.mine)===mineID);
  if(!base || Math.min(dist(a,base),dist(a,pos(base.mine)))>13 ||
     (!selfDefense && !army.some(b=>b.getTypeName()==='Archer' && dist(pos(b),a)<13)))return null;
  if(visible.some(e=>e.damage>0 && e.type!=='Wolf' && dist(e,a)<12))return null;
  if(!job && !enemyWrappers.some(e=>e.getTypeName()==='Wolf' && dist(pos(e),a)<16))return null;
  return base.mine;
}
function manageMineContact(){
  const fighters=S.contactFighters??={},previous=S.wolfMotion??{};
  const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
  const wolves=scope.getUnits({enemyOf:me,type:'Wolf'}).filter(e=>visibleEnemy(e,tick));
  const movement={};
  for(const e of wolves){
    const p=pos(e),old=previous[id(e)];
    movement[id(e)]=old && tick-old.tick<=4?{x:p.x-old.x,y:p.y-old.y}:null;
    previous[id(e)]={...p,tick};
  }
  for(const key of Object.keys(previous))if(previous[key].tick!==tick)delete previous[key];
  // During reload, let the threatened bow fall back toward its miners.
  for(const bow of army.filter(u=>u.getTypeName()==='Archer')){
    if(lightWolfWall && S.wallSeats[id(bow)])continue;
    const p=pos(bow),foes=wolves.filter(e=>e.getValue('targetUnit')?.id===id(bow) && dist(p,pos(e))<4.5);
    if(!foes.length || visible.some(e=>e.damage>0 && e.type!=='Wolf' && dist(e,p)<12) ||
       tick-bow.getValue('tickOfLastWeaponFired')>=bow.getEffectiveValue('weaponCooldown')-2)continue;
    const line=bases.find(b=>b.finished && b.mine && dist(pos(b.mine),p)<12);
    if(!line)continue;
    const closest=q=>Math.min(...wolves.map(e=>dist(q,pos(e))));
    const current=closest(p);let best=null,score=-Infinity;
    for(let dx=-3;dx<=3;dx++)for(let dy=-3;dy<=3;dy++){
      const q={x:Math.round(p.x)+dx,y:Math.round(p.y)+dy},length=dist(q,p);
      if(length<1 || length>3.5 || closest(q)<current+.6 || !scope.positionIsPathable(q.x,q.y))continue;
      const walk=scope.getGroundDistance(p.x,p.y,q.x,q.y);
      if(walk<=0 || walk>length+1)continue;
      const value=Math.min(5.5,closest(q))-.55*dist(q,pos(line.mine))-.2*walk;
      if(value>score){score=value;best=q;}
    }
    if(best)combatOrder('Move',[bow],best);
  }
  for(const w of workers){
    const key=id(w),old=fighters[key],mine=contactMine(w,true),a=pos(w),action=w.getCurrentOrderName()||'';
    if(S.woundedWallMiners?.[key] || recovering[key]!==undefined || buildersAtSite.has(key) || key===S.wallGuard){delete fighters[key];continue;}
    if(!mine){if(old)delete fighters[key];continue;}
    if(!old && action!=='Mine')continue;
    const near=wolves.filter(e=>{
      const p=pos(e),gap=dist(a,p)-w.getEffectiveValue('radius')-e.getEffectiveValue('radius');
      if(e.getValue('targetUnit')?.id===key && gap<=e.getEffectiveValue('range')+.15)return true;
      const target=byID[e.getValue('targetUnit')?.id],bow=target?.getTypeName()==='Archer'?target:null;
      const pressed=bow && dist(pos(bow),p)-e.getEffectiveValue('radius')-bow.getEffectiveValue('radius')<=e.getEffectiveValue('range')+.4;
      if(gap>w.getEffectiveValue('range')+.15 && !(pressed && gap<=1.6))return false;
      const v=movement[id(e)],anchor=pressed?pos(bow):a;
      if(v && (p.x-anchor.x)*v.x+(p.y-anchor.y)*v.y>.025*Math.max(1,dist(p,anchor)))return false;
      return army.some(b=>b.getTypeName()==='Archer' && canCover(b,p,e.getEffectiveValue('radius')));
    }).sort((l,r)=>dist(pos(l),a)-dist(pos(r),a)||byId(l,r));
    if(near.length){
      const foe=near[0];fighters[key]={mine:id(mine)};
      if(action!=='Attack' || w.getValue('targetUnit')?.id!==id(foe))scope.order('Attack',[w],{unit:foe});
    }else if(old){
      scope.order('Mine',[w],{unit:mine});
      delete fighters[key];delete S.orders[key];
    }
  }
}


function screenArchers(w,point) {
  const site=S.naturalOpening?.wall?.pocket;
  if(!site || S.launched || now>=360 || (dist(pos(w),site)>24 && (!point || dist(point,site)>20)))return [];
  return army.filter(b=>S.openingBows?.includes(id(b)) && b.getValue('isAlive') && dist(pos(b),site)<=18);
}
function canCover(b,point,radius) {
  return dist(pos(b),point)<=b.getEffectiveValue('range')+b.getEffectiveValue('radius')+radius;
}
function withdrawWorker(w,bows) {
  const plans=S.workerScreenOrders??={};
  const plan=plans[id(w)]??={};
  delete plan.foe;
  delete S.orders[id(w)];
  const a=pos(w);
  const bow=bows.slice().sort((l,r)=>dist(pos(l),a)-dist(pos(r),a)||byId(l,r))[0];
  const q=bow && reachableFrom(w,bow.getX(),bow.getY());
  if(q && dist(q,pos(bow))<4 && dist(a,pos(bow))>2 && dist(q,a)>1) {
    if(!plan.returnTo || dist(q,plan.returnTo)>1 || w.getCurrentOrderName()!=='Move')scope.order('Move',[w],q);
    plan.returnTo=q;
  } else {
    if(w.getCurrentOrderName()!=='Hold Position')scope.order('Hold Position',[w]);
    delete plan.returnTo;
  }
}
function blockWorkerPursuit(w,name,target) {
  if(w.getTypeName()!=='Worker' || (name!=='Attack' && name!=='AMove'))return false;
  if(target?.unit?.getTypeName()==='Wolf' && contactMine(w))return true;
  const destination=target?.unit?pos(target.unit):target;
  const bows=screenArchers(w,destination);
  if(!bows.length)return false;
  const foe=target?.unit;
  if(foe && foe.getTypeName()!=='Wolf')return false;
  const plans=S.workerScreenOrders??={};
  if(!foe && !plans[id(w)] && !enemyWrappers.some(e=>e.getTypeName()==='Wolf' && dist(pos(e),pos(w))<14))return false;
  const point=foe?pos(foe):target;
  if(!point)return false;
  const covered=(!foe || visibleEnemy(foe,Math.round(scope.getCurrentGameTimeInSec()*20))) &&
    bows.some(b=>canCover(b,point,foe?foe.getEffectiveValue('radius'):0));
  if(bows.every(b=>dist(pos(w),pos(b))>b.getEffectiveValue('range')+1) && !plans[id(w)])return true;
  if(!covered || (plans[id(w)]?.returnTo && bows.every(b=>dist(pos(b),pos(w))>2.5))){
    withdrawWorker(w,bows);
    return true;
  }
  plans[id(w)]={foe:foe && id(foe),point};
  return false;
}
function checkWorkerScreens() {
  const plans=S.workerScreenOrders;
  if(!plans)return;
  for(const [key,plan] of Object.entries(plans)){
    const w=byID[key];
    if(w && contactMine(w)){delete plans[key];continue;}
    if(!w || !w.getValue('isAlive') || now>=360 || S.launched){delete plans[key];continue;}
    const action=w.getCurrentOrderName();
    if(!['Attack','AMove'].includes(action)){
      if(!plan.returnTo || action!=='Move' || dist(pos(w),plan.returnTo)<1.5)delete plans[key];
      continue;
    }
    const target=w.getValue('targetUnit')?.id ?? plan.foe;
    const foe=target && enemyWrappers.find(u=>id(u)===target && u.getValue('isAlive') && visibleEnemy(u,Math.round(scope.getCurrentGameTimeInSec()*20)));
    if(foe && foe.getTypeName()!=='Wolf'){delete plans[key];continue;}
    const bows=screenArchers(w),point=foe?pos(foe):plan.point;
    if((target && !foe) || !point || !bows.some(b=>canCover(b,point,foe?foe.getEffectiveValue('radius'):0)))withdrawWorker(w,bows);
  }
}
if(!S.launched && (visible.some(e=>e.type==='Wolf') || Object.keys(S.contactFighters||{}).length)){
  manageMineContact();
  for(let ms=100;ms<1000;ms+=100)scope.setTimeout(manageMineContact,ms);
}
if(!S.launched && now<360 && (Object.keys(S.workerScreenOrders||{}).length || nearWall.some(e=>e.type==='Wolf'))){
  for(let ms=50;ms<1000;ms+=50)scope.setTimeout(checkWorkerScreens,ms);
}


if(castleFight){
  const {worker,bow,target}=castleFight;
  for(const u of [worker,bow]){
    if(u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==id(target))
      combatOrder('Attack',[u],{unit:target});
  }
}
// A hit supplies an impact point and an eight-way bearing. Look for nearby
// unseen ground in that sector, then use ordinary vision to select a target.
function respondToIncomingFire() {
  const state=S.incomingFire ||= {lastHit:-1, investigations:0};
  state.responders=new Set();
  const fighters=enemyWrappers.filter(u=>u.getTypeName()!=='Worker');
  if(state.catapult && now-state.catapult.evidence>7) delete state.catapult;
  let tracked=state.catapult && fighters.find(e=>id(e)===state.catapult.id);
  for(const u of army) {
    const hit=u.getLastAttack?.();
    if(!hit || hit.time<=state.lastHit || now-hit.time>2) continue;
    const d=hit.direction, length=Math.hypot(d.x,d.y);
    if(!length) continue;
    const aligned=p=>{
      const dx=p.x-hit.x, dy=p.y-hit.y, range=Math.hypot(dx,dy);
      return range>0 && range<=13 && (dx*d.x+dy*d.y)/(length*range)>.91;
    };
    // A visible siege unit in range on the incoming bearing can be identified
    // during an ordinary unit fight as well as during an attack on a building.
    if(!state.catapult) {
      const shooter=fighters.find(e=>e.getTypeName()==='Catapult' && aligned(pos(e)) &&
        dist(pos(e),hit)<=e.getEffectiveValue('range')+2);
      if(shooter) {
        tracked=shooter;
        state.point=pos(shooter);
        state.origin={x:hit.x,y:hit.y};
        state.catapult={id:id(shooter),lastSeen:state.point,evidence:now};
      }
    }
    const pursuing=state.catapult && aligned(state.catapult.lastSeen);
    if(pursuing && tracked) {
      state.catapult.evidence=now;
      state.lastHit=hit.time;
      continue;
    }
    if(!pursuing && fighters.concat(enemyBuildings,enemyWrappers.filter(e=>e.getTypeName()==='Worker')).some(e=>
      e.getEffectiveValue('dmg')>0 && aligned(pos(e)) &&
      dist(pos(e),hit)<=e.getEffectiveValue('range')+2)) continue;
    const scouts=army.filter(a=>a.getTypeName()==='Archer' && dist(pos(a),hit)<=10);
    if(!scouts.length) continue;
    // Break a siege only when the local force is occupied with a structure.
    const sieging=army.some(a=>dist(pos(a),hit)<12 && a.getCurrentOrderName()==='Attack' &&
      enemyBuildings.some(b=>id(b)===a.getValue('targetUnit')?.id));
    if(!sieging && !pursuing) continue;
    const lead=scouts[0];
    let point=null, best=Infinity;
    for(let x=Math.max(1,Math.ceil(hit.x)-11);x<Math.min(scope.getMapWidth(),hit.x+12);x++)
      for(let y=Math.max(1,Math.ceil(hit.y)-11);y<Math.min(scope.getMapHeight(),hit.y+12);y++) {
        if(!aligned({x,y}) || scope.canSeeField(x,y) || !scope.positionIsPathable(x,y)) continue;
        const score=pursuing ? dist({x,y},state.catapult.lastSeen) :
          Math.hypot(x-hit.x-8*d.x/length,y-hit.y-8*d.y/length);
        if(score>=best || !scope.isReachable(Math.ceil(lead.getX()),Math.ceil(lead.getY()),x,y)) continue;
        best=score;point={x,y};
      }
    if(point) {
      if(pursuing) state.catapult.evidence=hit.time;
      state.lastHit=hit.time;state.origin={x:hit.x,y:hit.y};state.point=point;
      state.investigations++;state.first ??= now;
    }
  }
  if(!state.point || (!state.catapult && now-state.lastHit>5)) return;
  const squad=army.filter(u=>dist(pos(u),state.origin)<13);
  const nearbyThreat=fighters.filter(e=>dist(pos(e),state.point)<8).sort((a,b)=>
    Number(b.getTypeName()==='Catapult')-Number(a.getTypeName()==='Catapult') || dist(pos(a),state.point)-dist(pos(b),state.point))[0];
  if(!tracked && nearbyThreat?.getTypeName()==='Catapult') tracked=nearbyThreat;
  if(tracked) {
    const lastSeen=pos(tracked);
    state.catapult={id:id(tracked),lastSeen,evidence:now};
    state.point=lastSeen;
  }
  const threat=state.catapult ? tracked : nearbyThreat;
  for(const u of squad) {
    if(threat) {
      const snapshot=ownSnapshots[id(u)];
      if(snapshot.friendlyFire && own.some(a=>dist(pos(a),pos(threat))<snapshot.splash+ownSnapshots[id(a)]?.radius)) continue;
      combatOrder('Attack',[u],{unit:threat});
    } else if(u.getTypeName()==='Archer') combatOrder('Move',[u],state.point);
    else if(u.getCurrentOrderName()==='Attack') combatOrder('Stop',[u]);
    else continue;
    // Preserve the search order through fog. Once the shooter is visible,
    // contact micro can maneuver and fire using the newly acquired target.
    if(!threat)state.responders.add(id(u));
  }
}
respondToIncomingFire();
// For this two-Den wall defense, wait for Wolves to enter the protected economy.
  // Issue one group order so the distant miners start at the same time as the nearest.
  function defendInsideWall(){
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const crew=scope.getUnits({player:me,type:'Worker'});
    const visibleWolves=scope.getUnits({enemyOf:me,type:'Wolf'}).filter(w=>visibleEnemy(w,tick));
    const wolves=visibleWolves.filter(w=>shelteredByOpeningWall(pos(w),openingPlan.wall) && bases.some(b=>b.mine &&
      (dist(pos(w),pos(b.mine))<=7 || dist(pos(w),b)<=6)));
    const recovering=new Set();
    const lines=bases.filter(b=>b.finished && b.mine);
    for(const w of crew){
      if(w.getCurrentHP()>w.getEffectiveValue('hp')*.25 || !lines.length || !visibleWolves.some(e=>bases.some(b=>dist(pos(e),b)<18))){delete S.woundedWallMiners?.[id(w)];continue;}
      if(!wolves.length && !visibleWolves.some(e=>dist(pos(w),pos(e))<12) && !S.woundedWallMiners?.[id(w)])continue;
      const clearance=b=>Math.min(40,...visibleWolves.map(e=>dist(pos(e),pos(b.mine))));
      const safe=lines.filter(b=>clearance(b)>=14);
      const prior=S.woundedWallMiners?.[id(w)];
      const line=safe.find(b=>id(b.mine)===prior) || (safe.length ?
        safe.slice().sort((a,b)=>dist(pos(w),pos(a.mine))-dist(pos(w),pos(b.mine)))[0] :
        lines.slice().sort((a,b)=>clearance(b)-clearance(a))[0]);
      (S.woundedWallMiners??={})[id(w)]=id(line.mine);
      S.jobs[id(w)]=line.id;S.jobMines[id(w)]=id(line.mine);
      recovering.add(id(w));
      const target=w.getValue('targetUnit')?.id;
      if(w.getCurrentOrderName()!=='Mine' || (target!==id(line.mine) && target!==line.id))scope.order('Mine',[w],{unit:line.mine});
    }
    if(wolves.length){
      const target=wolves.sort((a,b)=>a.getCurrentHP()-b.getCurrentHP()||byId(a,b))[0];
      const entering=S.wallWorkerTarget===undefined;
      for(const w of crew){
        if(recovering.has(id(w)))continue;
        const foe=wolves.slice().sort((a,b)=>dist(pos(a),pos(w))-dist(pos(b),pos(w))||byId(a,b))[0],close=dist(pos(foe),pos(w));
        if(!entering && close<3.3 && w.getCurrentHP()<=45 && wolves.some(e=>e.getValue('targetUnit')?.id===id(w))){
          const retreat=bases.filter(b=>b.mine && b.finished).sort((a,b)=>dist(pos(b.mine),pos(foe))-dist(pos(a.mine),pos(foe)))[0];
          if(retreat){if(w.getCurrentOrderName()!=='Mine'||w.getValue('targetUnit')?.id!==id(retreat.mine))scope.order('Mine',[w],{unit:retreat.mine});continue;}
        }

        const victim=close<2.2 ? foe : target;
        if(w.getCurrentOrderName()!=='Attack'||w.getValue('targetUnit')?.id!==id(victim))scope.order('Attack',[w],{unit:victim});
      }
      S.wallWorkerTarget=id(target);
    }else if(S.wallWorkerTarget!==undefined){
      for(const w of crew){
        if(recovering.has(id(w)) || w.getCurrentOrderName()!=='Attack')continue;
        const base=bases.find(b=>b.id===S.jobs[id(w)] && b.mine) ||
          bases.filter(b=>b.mine).sort((a,b)=>dist(pos(w),a)-dist(pos(w),b))[0];
        if(base)scope.order('Mine',[w],{unit:base.mine});
      }
      delete S.wallWorkerTarget;
    }
  }
  if(groupWallDefense){
    defendInsideWall();
    for(const delay of [200,400,600,800])scope.setTimeout(defendInsideWall,delay);
  }


S.debug={shipThreshold:S.shipThreshold,lift:S.liftPlan,flight:flight.size,ready:S.liftReady,workshopPlan:S.workshopPlan,incomingFire:S.incomingFire,time:now,groupedScout:S.groupedScout,holdTogether,assetDefence:S.assetDefence,expansion:{miningGoal,healthyMines:healthyMines.size,firstAttackAt:S.firstAttackAt},commander:{...S.commander,combatSupply,missingMiners,forwardComparison:S.forwardAssessment,forwardWaypoint:push?.route[push.index],pushReview:S.pushReview},phase:opening.phaseNames?.[S.phase] || phaseNames[S.phase],blocking:blocking||'building / producing',
  unitGoldTrade:trade.lastTotals && {...trade.lastTotals,defensiveLead:tradeLead},
  twoDen:S.is2Den || null,
  rushResponse:C.emergencySecondBarracks?S.firstRushReport:null,
  surplusDefenseTime:S.surplusDefenseTime,
  scouting:{id:S.scoutId||null,position:scout?pos(scout):null,mine:S.surveyMine||null,next:S.nextScout},
  supply:scope.getCurrentSupply(),capacity,cap,maxed:S.maxed,launched:S.launched,workers:workers.length,workerTarget,
  gold:scope.getGold(),reservationTarget:reserved,reserved:Math.min(budget,reserved),spendable:Math.max(0,budget-reserved),targets,
  bases:bases.map(b=>({id:b.id,x:b.x,y:b.y,threat:Math.round(b.threat),support:Math.round(b.support),workers:safeBases.find(s=>s.id===b.id)?.workers||0})),
  militia:Object.keys(militia).length,workerDefense,squads:Object.fromEntries(activeNames.map(n=>[n,S.squads[n]])),predictions:S.predictions,stats:S.stats};
sevenHandleChat(chat, objective, sevenCommanderReports);
if(C.debug&&now-S.lastDebug>=C.debugInterval) { console.log('[Venibot] '+JSON.stringify(S.debug)); S.lastDebug=now; }
// Bound histories and remove dead-unit bookkeeping; investment records remain for loss auditing.
for(const table of [S.jobs,S.jobMines,S.orders]) Object.keys(table).forEach(k=>{if(!byID[k])delete table[k];});

// Use the same reload step and screen geometry for escorts and assigned guards.
function defensiveStep(a,close,enemies,screen,workerScreen,marchingToNatural) {
  let exposedArcher=a.type==='Archer'&&a.ready>8&&close&&P.edge(a,close)<2;
  if(exposedArcher&&workerScreen) {
    // A worker on the opposite side of the squad cannot block this Wolf.
    const length=Math.max(0.01,dist(a,close)),dx=(close.x-a.x)/length,dy=(close.y-a.y)/length;
    exposedArcher=!screen.some(w=>{
      const x=w.x-a.x,y=w.y-a.y,along=x*dx+y*dy;
      return along>0&&along<length&&Math.abs(y*dx-x*dy)<1.5;
    });
    if(exposedArcher) S.stats.exposedArcherSteps=(S.stats.exposedArcherSteps||0)+1;
  }
  if(close&&((a.minRange&&P.edge(a,close)<a.minRange+1)||exposedArcher)) {
    const d=Math.max(0.1,dist(a,close));
    let step={x:a.x+(a.x-close.x)/d*3,y:a.y+(a.y-close.y)/d*3};
    if(exposedArcher && marchingToNatural && close.type==='Wolf') {
      const helpers=screen.filter(w=>dist(a,w)<12);
      helpers.sort((left,right)=>dist(a,left)-dist(a,right)||left.id-right.id);
      if(helpers.length) {
        const dx=(a.x-close.x)/d,dy=(a.y-close.y)/d;
        const side=(helpers[0].x-a.x)*(-dy)+(helpers[0].y-a.y)*dx>=0?1:-1;
        const flank={x:a.x+dx-2.8*dy*side,y:a.y+dy+2.8*dx*side};
        if(dist(flank,helpers[0])+1<dist(step,helpers[0]) &&
            scope.positionIsPathable(Math.ceil(flank.x),Math.ceil(flank.y)) &&
            !enemies.some(e=>e.type==='Wolf' && dist(flank,e)<Math.min(2.5,dist(a,e)))) step=flank;
      }
    }
    return step;
  }
  return null;
}

function staffNaturalScreen() {
  if(openingCastle && !S.naturalCrew) S.naturalCrew={castle:openingCastle.id,workers:[]};
  const crew=S.naturalCrew;
  if(!crew) return;
  const site=bases.find(b=>b.id===crew.castle);
  if(!site) { delete S.naturalCrew; return; }
  if(!site.finished) {
    const selected=Object.entries(S.assetDefence).filter(([enemy])=>
      visible.some(e=>e.id===Number(enemy) && dist(e,site)<18)).flatMap(([,plan])=>plan.fighters);
    if(workerDefense?.at==='natural' || workerDefense?.at==='escort') selected.push(...Object.keys(militia).map(Number));
    crew.workers=crew.workers.filter(w=>byID[w]);
    for(const wid of selected) if(wid!==S.repairs[site.id]?.worker && !crew.workers.includes(wid) && crew.workers.length<selected.length) crew.workers.push(wid);
  }
  const waiting=[];
  for(const wid of crew.workers) {
    const w=byID[wid];
    if(!w || committed[wid]) continue;
    if(castleContact && !site.finished && !usedWorkers[wid]) coverFoundation(w,castleContact);
    if(castleScreeners.has(wid)) {militia[wid]=true;continue;}
    if(usedWorkers[wid] || militia[wid] || contactMine(w) || /^Build |^Repair$/.test(w.getCurrentOrderName()||'')) {
      if(site.finished && site.mine) waiting.push(wid);
      continue;
    }
    if(site.finished && site.mine) {
      scope.order('Mine',[w],{unit:site.mine});
      S.jobs[wid]=site.id; S.jobMines[wid]=id(site.mine);
    } else {
      // Hold the approach on the home side of the foundation, within Archer cover.
      const length=Math.max(1,dist(home,site));
      const point={x:site.x+4*(home.x-site.x)/length,y:site.y+4*(home.y-site.y)/length};
      move(w,point,'AMove');
      militia[wid]=true;
    }
    usedWorkers[wid]=true;
  }
  crew.covering=[...castleScreeners];
  if(site.finished) {
    if(waiting.length) crew.workers=waiting;
    else delete S.naturalCrew;
  }
}

function holdArcherScreen(){
  const distanceToBows=e=>Math.min(...screenBows.map(u=>dist(pos(u),e)));
  const foe=screenWolves.slice().sort((a,b)=>distanceToBows(a)-distanceToBows(b)||a.id-b.id)[0];
  if(groupWallDefense)return;
  if(foe){
    const bow=screenBows.slice().sort((a,b)=>dist(pos(a),foe)-dist(pos(b),foe)||byId(a,b))[0];
    const selected=new Set(Object.entries(S.assetDefence)
      .filter(([foe])=>screenWolves.some(e=>e.id===Number(foe))).flatMap(([,plan])=>plan.fighters));
    if(workerDefense && screenWolves.some(e=>e.id===workerDefense.target)){
      for(const wid of Object.keys(militia))selected.add(Number(wid));
    }
    let vacancies=selected.size-Object.keys(committed).length;
    for(const wid of selected){
      if(vacancies<=0)break;
      const w=byID[wid];
      if(committed[wid] || S.arrivedScreen[wid] || !w || w.getCurrentHP()<w.getEffectiveValue('hp') || reachedScreenBow(w,bow) || /^Build |^Repair$/.test(w.getCurrentOrderName()||'') ||
        Object.values(S.repairs).some(r=>r.worker===wid))continue;
      committed[wid]=id(bow);
      vacancies--;
      delete S.workerScreenOrders?.[wid];
    }
  }
  for(const wid of Object.keys(committed)){
    const w=byID[wid],p=pos(w),bow=byID[committed[wid]];
    usedWorkers[wid]=true;
    militia[wid]=true;
    if(!foe){
      if(w.getCurrentOrderName()!=='Hold Position')scope.order('Hold Position',[w]);
      continue;
    }

    const back=pos(bow),length=Math.max(.1,dist(back,foe)),step=Math.min(2,length/2)/length;
    const point=reachableFrom(w,back.x+(foe.x-back.x)*step,back.y+(foe.y-back.y)*step);
    if(point && dist(p,point)>.7)scope.order('Move',[w],point);
    else if(w.getCurrentOrderName()!=='Hold Position')scope.order('Hold Position',[w]);
  }
}

function directGuardArchers(militia) {
  const helpers=workers.filter(w=>militia[id(w)] || defence.assisting.has(id(w))).map(w=>ownSnapshots[id(w)]);
  for(const {a,target,victim,contact,point,stalled} of defence.archers) {
    const screen=helpers.filter(w=>dist(w,point)<12);
    const close=contact.filter(e=>!e.flying && e.range<a.range && e.damage>0)
      .sort((l,r)=>dist(a,l)-dist(a,r)||l.id-r.id)[0];
    // Compare fighting here with regrouping behind Workers. A reload step
    // belongs to the selected kiting plan, even when an enemy is very close.
    const decision=S.guardForecasts[a.id];
    if(decision){
      const u=byID[a.id];
      if(decision.point && dist(a,decision.point)>0.75 && !((decision.choice==='kite' || decision.choice==='meet') && P.canFireWhileRegrouping(a,target,0,contact))) move(u,decision.point);
      else if(stalled && P.edge(a,target)>a.range) move(u,target);
      else order('Attack',[u],{unit:victim},2);
      continue;
    }
    const step=defensiveStep(a,close,contact,screen,screen.length>0,true);
    const u=byID[a.id];
    if(step && dist(step,point)<=Math.max(12,dist(a,point))) move(u,step);
    else if(stalled && P.edge(a,target)>a.range) move(u,target);
    else order('Attack',[u],{unit:victim},2);
  }
}

// Reserve defenders before mining. An expanding opening may also need escort cover.
function defendWorkers(openingCastle) {
  const militia={};
  // Interrupt construction near our buildings, including the forward wall
  // beyond the mining line. Prefer the Worker actually building the tower.
  const tower=enemyBuildings.find(b=>{
    if(b.getTypeName()!=='Watchtower' || !b.isUnderConstruction())return false;
    const site=pos(b);
    if(!buildings.some(ownBuilding=>dist(site,pos(ownBuilding))<16))return false;
    if(visible.some(e=>!e.building && e.damage>0 && e.type!=='Worker' && dist(e,site)<=e.range+4))return false;
    // Risk tower fire only when the new foundation is close to a working Castle.
    return bases.some(base=>base.finished && dist(site,base)<14) ||
      !enemyBuildings.some(other=>!other.isUnderConstruction() && other.getEffectiveValue('dmg')>0 &&
        dist(pos(other),site)<=other.getEffectiveValue('range')+4);
  });
  if(tower){
    const site=pos(tower);
    const miners=workers.filter(w=>!usedWorkers[id(w)] && id(w)!==S.scoutId &&
      !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && dist(pos(w),site)<42)
      .sort((a,b)=>dist(pos(a),site)-dist(pos(b),site)||id(a)-id(b));
    const builder=enemyWrappers.find(u=>u.getTypeName()==='Worker' && u.getValue('targetUnit')?.id===id(tower));
    const pull=Math.max(0,Math.min(6,workers.length-2));
    for(const w of miners.slice(0,pull)){
      order('Attack',[w],{unit:builder||tower},2);
      militia[id(w)]=true;
    }
    if(Object.keys(militia).length) return {militia,workerDefense:null};
  }
  if(defence.handled.size && visible.every(e=>e.building || e.flying || !e.damage || defence.handled.has(e.id))) return {militia,workerDefense:null};
  // A forward builder is observable before its Barracks produces a combat unit.
  const proxySite=enemyBuildings.find(b=>['Barracks','Wolves Den','Watchtower'].includes(b.getTypeName()) &&
    b.isUnderConstruction() && bases.some(base=>base.finished&&dist(pos(b),base)<30));
  if(!raided && proxySite && !visible.some(e=>!e.building&&e.type!=='Worker'&&e.damage>0&&dist(e,pos(proxySite))<12)) {
    const target=enemyWrappers.find(e=>e.getTypeName()==='Worker'&&dist(pos(e),pos(proxySite))<6)||proxySite;
    const crew=workers.filter(w=>!usedWorkers[id(w)]&&id(w)!==S.scoutId&&dist(pos(w),pos(proxySite))<29 &&
      !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') && !Object.values(S.repairs).some(r=>r.worker===id(w)) &&
      w.getCurrentHP()>w.getEffectiveValue('hp')*0.65).sort((a,b)=>dist(pos(a),pos(target))-dist(pos(b),pos(target))||id(a)-id(b));
    for(const w of crew.slice(0,Math.min(5,Math.floor(workers.length/2)))) {
      order('Attack',[w],{unit:target},2); militia[id(w)]=true;
    }
  }
  const naturalContact=bases.find(b=>(b===openingCastle || (b.id===S.naturalId && now<S.naturalHold?.until)) &&
    visible.some(e=>!e.building&&!e.flying&&e.type!=='Worker'&&e.damage>0&&dist(e,b)<11));
  // Wolves can intercept the reinforcements between Castles, outside both defense radii.
  const marchContact=(openingCastle || S.pending.Castle || now<S.naturalHold?.until) &&
    army.find(u=>S.assignment[id(u)]==='escort' && visible.some(e=>e.type==='Wolf'&&dist(e,pos(u))<7));
  const protectNatural=!!(marchContact || naturalContact);
  // Defend the people and buildings around each Castle, including its mineral line.
  // A group in contact starts a defense; keep covering the site while stragglers remain.
  const groundContacts=visible.filter(e=>!e.building && !e.flying && e.damage>0 && e.type!=='Wolf' && !defence.handled.has(e.id) && !cageTargets.has(e.id));
  const localRaids=[];
  for(const base of bases) {
    const nearby=groundContacts.filter(e=>dist(e,base)<16);
    if(!nearby.length) continue;
    const assets=observations.filter(u=>(u.type==='Worker'||u.building) && dist(u,base)<14);
    if((nearby.length>=3 || S.defendingBase===base.id) &&
      nearby.some(e=>assets.some(u=>P.edge(e,u)<=Math.max(5,e.range)))) {
      localRaids.push({base,contacts:nearby,power:nearby.reduce((sum,e)=>sum+P.power(e),0)});
    }
  }
  localRaids.sort((a,b)=>b.power-a.power || a.base.id-b.base.id);
  // Preserve the existing escort and raid response when it already covers the fight.
  const coveredRaid=raided && groundContacts.some(e=>dist(e,raided)<11);
  const localRaid=protectNatural || coveredRaid ? null : localRaids[0];
  S.defendingBase=localRaid?.base.id;
  const defendedSite=localRaid?.base || (marchContact?{...pos(marchContact),support:0}:naturalContact || raided);
  let workerDefense=null;
  if(defendedSite) {
    const intruders=localRaid?.contacts || groundContacts.filter(e=>dist(e,defendedSite)<11);
    const defenders=own.filter(u=>u.getTypeName()!=='Worker' && ownSnapshots[id(u)].damage>0);
    const guards=defenders.filter(u=>dist(pos(u),defendedSite)<12).reduce((p,u)=>p+P.power(ownSnapshots[id(u)]),0);
    const deficit=intruders.reduce((p,e)=>p+P.power(e),0)*1.35-guards-defendedSite.support;
    const inContact=localRaid || protectNatural || intruders.some(e=>dist(e,defendedSite)<6 || workers.concat(defenders).some(u=>dist(pos(u),e)<5));
    if(inContact && deficit>0 && intruders.length) {
      intruders.sort((a,b)=>a.hp/a.maxHP-b.hp/b.maxHP||dist(a,defendedSite)-dist(b,defendedSite)||a.id-b.id);
      const target=enemyWrappers.find(e=>id(e)===intruders[0].id);
      // The starting mineral line can be across the natural from the fight.
      const homeMine=bases.find(b=>b.finished && dist(b,home)<5)?.mine;
      const canJoin=w=>!defence.managedWorkers.has(id(w)) && (dist(pos(w),defendedSite)<(protectNatural?28:13) ||
        (protectNatural && dist(pos(w),defendedSite)<42 &&
          ((homeMine && dist(pos(w),pos(homeMine))<10) || w.getCurrentOrderName()==='Attack')));
      const pull=workers.filter(w=>!militia[id(w)] && !usedWorkers[id(w)] && id(w)!==S.scoutId && canJoin(w) &&
        !Object.values(S.repairs).some(r=>r.worker===id(w)) && !/^Build |^Repair$/.test(w.getCurrentOrderName()||'') &&
        (localRaid || w.getCurrentHP()>w.getEffectiveValue('hp')*0.65)).sort((a,b)=>dist(pos(a),intruders[0])-dist(pos(b),intruders[0])||id(a)-id(b));
      let covered=0, pulled=0;
      // When a group reaches the economy, match the uncovered threat even if the mine must pause.
      const available=localRaid ? pull : pull.slice(0,Math.min(8,Math.max(0,workers.length-4)));
      // Finish construction later if every available miner together is still outmatched.
      if(localRaid && pull.reduce((sum,w)=>sum+P.power(ownSnapshots[id(w)]),0)<deficit) {
        available.push(...workers.filter(w=>id(w)!==S.scoutId && !S.evacuatingWorkers[id(w)] && !militia[id(w)] && canJoin(w) && !pull.includes(w)));
      }
      for(const w of available) {
        if((covered>=deficit) || !target) break;
        // In a crowded fight, hit someone within reach before walking around the crowd.
        const adjacent=localRaid && intruders.find(e=>P.edge(ownSnapshots[id(w)],e)<=ownSnapshots[id(w)].range);
        const victim=adjacent ? enemyWrappers.find(e=>id(e)===adjacent.id) : target;
        order('Attack',[w],{unit:victim},2); militia[id(w)]=true; covered+=P.power(ownSnapshots[id(w)]); pulled++;
      }
      workerDefense={at:marchContact?'escort':naturalContact?'natural':'base',target:intruders[0].id,x:defendedSite.x,y:defendedSite.y,
        intruders:intruders.length,guards,support:defendedSite.support,deficit,pulled,covered};
    }
  }
  return {militia,workerDefense};
}

// Carry the attack through contact while leaving workers, base guards and wall seats to their owners.
function runFieldMicro(claimed){
  const squad=mainMembers.filter(u=>!committed[id(u)] && !S.wallSeats[id(u)] && !assetGuards.has(id(u)) && !S.incomingFire?.responders?.has(id(u)));
  // When the commander reallocates a fighting Archer, cover the withdrawal of its
  // squad while the same enemies are still within reach of the new assignment.
  const previous=S.fieldMicro?.rangedContact;
  if(previous){
    const known=new Set(previous.enemies);
    const engaged=visible.filter(e=>known.has(e.id) && e.damage>0 && !e.building);
    for(const u of army){
      const key=id(u),role=desired[key];
      if(!previous.bows.has(key) || committed[key] || S.wallSeats[key] || assetGuards.has(key) || S.incomingFire?.responders?.has(key))continue;
      if(role!=='reserve' && !role?.startsWith('defend:'))continue;
      const base=role==='reserve'?null:bases.find(b=>'defend:'+b.id===role);
      if(base && base.threats.some(e=>!e.lastPositionCleared && !known.has(e.id)))continue;
      if(engaged.some(e=>dist(e,pos(u))<=u.getEffectiveValue('range')+5))squad.push(u);
    }
  }
  if(!S.fieldMicro && (!S.launched || squad.length<12))return;
  if(!squad.length){delete S.fieldMicro;return;}
  const contact=visible.some(e=>e.damage>0 && !e.building && squad.some(u=>dist(pos(u),e)<18));
  if(!contact && !S.fieldMicro)return;
  const state=S.fieldMicro || (S.fieldMicro={seen:now,history:[],impacts:[],observations:{}});
  if(contact)state.seen=now;
  if(now-state.seen>12){delete S.fieldMicro;return;}
  if(claimed)for(const u of squad)claimed.add(id(u));
  controlFieldUnits(squad,state);
  return true;
}
function controlFieldUnits(squad,state,contactIDs){
  const mode=contactIDs?'skirmish':'field';
  function act(recordContact=false){
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const units=squad.filter(u=>u.getValue('isAlive'));
    const enemies=scope.getUnits({enemyOf:me}).filter(u=>(!contactIDs || contactIDs.has(id(u))) &&
      visibleEnemy(u,tick) && units.some(f=>dist(pos(f),pos(u))<22));
    if(contactIDs && !enemies.length)return;
    const live=enemies.map(u=>({u,key:id(u),...pos(u),hp:u.getCurrentHP(),min:u.getEffectiveValue('minRange'),range:u.getEffectiveValue('range'),radius:u.getEffectiveValue('radius')}));
    const siege=enemies.filter(u=>u.getEffectiveValue('minRange')>1);
    const rocks=estimateCatapultImpacts(siege,units,tick,state);
    const threatsAiming=new Map();
    for(const enemy of live){
      const victim=enemy.u.getValue('targetUnit')?.id;
      if(victim==null)continue;
      if(!threatsAiming.has(victim))threatsAiming.set(victim,[]);
      threatsAiming.get(victim).push(enemy);
    }
    const shortestReach=live.reduce((reach,e)=>Math.min(reach,e.range),Infinity);
    if(recordContact){
      state.rangedContact=live.length && !siege.length && shortestReach>=5 ?
        {enemies:live.map(e=>e.key),bows:new Set(units.filter(u=>u.getTypeName()==='Archer').map(id))}:null;
    }
    const claims={};
    const marks=memory.filter(e=>e.minRange>1 && now-e.seen<5 && !e.lastPositionCleared && units.some(f=>dist(pos(f),e)<22));
    const goal=live.length ? scope.getCenterOfUnits(enemies) : marks[0] || enemyTarget;
    // Assign the firing arc in lateral order so opposite wings do not cross.
    let firingArc;
    if(live.length && !siege.length && !rocks.length && units.some(u=>
        u.getTypeName()==='Archer' && shortestReach>=u.getEffectiveValue('range'))){
      const length=Math.max(0.1,dist(goal,home));
      const dx=(goal.x-home.x)/length,dy=(goal.y-home.y)/length;
      const lateral=u=>dx*u.getY()-dy*u.getX();
      const ranks=units.slice().sort((l,r)=>lateral(l)-lateral(r)||id(l)-id(r));
      firingArc=new Map(ranks.map((u,i)=>{
        const angle=((i+0.5)/ranks.length-0.5)*4.8;
        const back=8*Math.cos(angle),side=8*Math.sin(angle);
        return [id(u),{x:goal.x-dx*back-dy*side,y:goal.y-dy*back+dx*side}];
      }));
    }
    for(const u of units){
      const a=pos(u), key=id(u), gun=u.getTypeName()==='Catapult';
      const range=u.getEffectiveValue('range'), radius=u.getEffectiveValue('radius'), speed=u.getEffectiveValue('movementSpeed');
      let best=Infinity,target=null,nearest=null,near=Infinity;
      for(const e of live){
        const gap=dist(a,e)-radius-e.radius;
        if(e.min<1 && gap-e.range<near){near=gap-e.range;nearest=e;}
        if(gun && (e.u.getFieldValue('isFlying') || gap<4.6))continue;
        const assigned=claims[e.key]||0;
        const score=Math.max(0,gap-range)*5+Math.max(0,e.hp-assigned)*0.018+(assigned>=e.hp?20:0)+gap*0.15-Math.min(5,e.range)*0.4;
        if(score<best){best=score;target=e;}
      }
      if(gun){
        // A gun under pressure uses its reload to reopen space inside its minimum range.
        if(nearest && near<2 && tick-u.getValue('tickOfLastWeaponFired')<u.getEffectiveValue('weaponCooldown')-8){
          const gap=Math.max(0.1,dist(a,nearest));
          const step={x:a.x+(a.x-nearest.x)*4/gap,y:a.y+(a.y-nearest.y)*4/gap};
          if(scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y))){
            issueMicroOrder(mode,'Move',[u],step);continue;
          }
        }
        const mark=target || marks[0];
        if(mark){
          if(mark.u && mark.min<1)issueMicroOrder(mode,'Attack',[u],{unit:mark.u});
          else issueMicroOrder(mode,'Attack Ground',[u],{x:mark.x,y:mark.y});
          claims[mark.key]=(claims[mark.key]||0)+50;
        }else if(!continuingMarch(u,goal)) issueMicroOrder(mode,'AMove',[u],goal);
        continue;
      }
      const ready=tick-u.getValue('tickOfLastWeaponFired')>=u.getEffectiveValue('weaponCooldown')-2;
      const inRange=target && dist(a,target)<range+radius+target.radius+0.25;
      const local=rocks.filter(r=>dist(a,r)<speed*r.ticksToImpact+r.radius+radius+1);
      const danger=local.some(r=>dist(a,r)<r.radius+radius+0.8);
      // In a ranged exchange only the Archers drawing fire need to give ground.
      // Leave time to settle back onto a target before the bow finishes reloading.
      const rangedLine=target && shortestReach>=range && !siege.length && !rocks.length;
      if(rangedLine && tick-u.getValue('tickOfLastWeaponFired')<u.getEffectiveValue('weaponCooldown')-7 &&
          threatsAiming.get(key)?.some(e=>dist(a,e)<e.range+radius+e.radius+2)){
        const gap=Math.max(0.1,dist(a,nearest));
        const step={x:a.x+(a.x-nearest.x)*4/gap,y:a.y+(a.y-nearest.y)*4/gap};
        if(scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y))){
          issueMicroOrder(mode,'Move',[u],step);continue;
        }
      }
      if(rangedLine && (!inRange || !ready) && !danger){
        const dest=firingArc.get(key);
        if(dist(a,dest)>1 && scope.positionIsPathable(Math.ceil(dest.x),Math.ceil(dest.y))){
          issueMicroOrder(mode,'Move',[u],dest);continue;
        }
      }
      if(target && (rangedLine || (inRange && ready && !danger))){
        claims[target.key]=(claims[target.key]||0)+u.getEffectiveValue('dmg');
        if(u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==target.key)issueMicroOrder(mode,'Attack',[u],{unit:target.u});
        continue;
      }
      let vx=(target||goal).x-a.x,vy=(target||goal).y-a.y;
      if(nearest && near<4 && !ready){
        vx=a.x-nearest.x;vy=a.y-nearest.y;
      }else if(siege.length && target && inRange){
        const x=a.x-goal.x,y=a.y-goal.y;
        vx=-y-0.2*x;vy=x-0.2*y;
      }
      const heading=Math.atan2(vy,vx);
      let choice=null,score=-Infinity;
      for(const diff of [0,0.55,-0.55,1.1,-1.1,1.8,-1.8,3.14]){
        const dx=Math.cos(heading+diff),dy=Math.sin(heading+diff),q={x:a.x+dx*3.5,y:a.y+dy*3.5};
        if(!scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y)))continue;
        let safety=2;
        for(const r of local){
          const step=Math.min(3.5,speed*Math.max(0,r.ticksToImpact-2));
          safety=Math.min(safety,Math.hypot(a.x+dx*step-r.x,a.y+dy*step-r.y)-radius-r.radius);
        }
        const value=safety*8-Math.abs(diff);
        if(value>score){score=value;choice=q;}
      }
      if(choice)issueMicroOrder(mode,'Move',[u],choice);
    }
  }
  act(true);
  for(let ms=100;ms<1000;ms+=100)scope.setTimeout(act,ms);
  return true;
}

// Extend the launched army's playbook to other Archers and Catapults already in contact.
function runEngagementMicro(){
  const claimed=new Set();
  const mainActive=runFieldMicro(claimed);
  const available=army.filter(u=>{
    const key=id(u);
    if(key===S.armyIntel?.id || S.assignment[key]?.startsWith('patrol:') || mainRaiderGuards.has(key) || (assetGuards.has(key) && visible.some(e=>e.flying && e.damage>0)))return false;
    if(claimed.has(key) || committed[key] || S.wallSeats[key] || S.incomingFire?.responders?.has(key))return false;
    return true;
  });
  const engaged=runLocalEngagements(available);
  return mainActive || engaged.size>0;
}

function runLocalEngagements(available){
  const foes=visible.filter(e=>!e.building && e.damage>0);
  const groups=[],engaged=new Set();
  for(const u of available){
    const key=id(u);
    const a=ownSnapshots[key];
    const contacts=foes.filter(e=>{
      if(e.type==='Worker' && !ownSnapshots[e.targetId] && a.targetId!==e.id)return false;
      return P.edge(a,e)<=Math.max(a.range,e.range)+3;
    });
    if(!contacts.length)continue;
    engaged.add(key);
    const enemies=new Set(contacts.map(e=>e.id)),units=[u];
    // Join units facing common targets, keeping separate fights on separate fronts.
    for(let i=groups.length-1;i>=0;i--){
      const group=groups[i];
      if(!contacts.some(e=>group.enemies.has(e.id)))continue;
      units.push(...group.units);
      for(const foe of group.enemies)enemies.add(foe);
      groups.splice(i,1);
    }
    groups.push({units,enemies});
  }
  const previous=S.engagementGroups || [];
  S.engagementGroups=groups.map(group=>{
    group.units.sort(byId);
    const index=previous.findIndex(g=>group.units.some(u=>g.ids.has(id(u))));
    const state=index<0?{history:[],impacts:[],observations:{}}:previous.splice(index,1)[0].state;
    controlFieldUnits(group.units,state,group.enemies);
    return {ids:new Set(group.units.map(id)),state};
  });
  return engaged;
}

if(runEngagementMicro()) return;
// Every member follows the main attack. Once a rock is in flight, evaluate the
// intended path against its landing time and adjust only units in the splash.
function issueMicroOrder(mode,name,units,target){
  if(!combatOrder(name,units,target))return;
  const time=scope.getCurrentGameTimeInSec();
  const metrics=S.stats.microOrders ||= {};
  const tally=metrics[mode] ||= {first:time,last:time,seconds:0,commands:{},firstContacts:[...new Set(visible.map(e=>e.type))]};
  if(!tally.seconds || Math.floor(time)!==Math.floor(tally.last))tally.seconds++;
  tally.last=time;
  tally.commands[name]=(tally.commands[name]||0)+1;
}
function advanceThroughSiege() {
  if (!S.launched) {
    delete S.shotApproach;
    return;
  }
  const squad = army.filter(u => desired[id(u)] === 'main' && !committed[id(u)] &&
    !S.wallSeats[id(u)] && !assetGuards.has(id(u)) && !S.incomingFire?.responders?.has(id(u)));
  if (!squad.length) return;
  const center = scope.getCenterOfUnits(squad);
  const nearby = visible.filter(e=>dist(e,center)<28);
  if (nearby.some(e=>e.type!=='Catapult' && (e.damage>0 || dist(center,e)<15))) return;
  if (!S.shotApproach && !nearby.some(e=>e.type==='Catapult')) return;
  const state = S.shotApproach || (S.shotApproach = {contact:now,moves:{},impacts:[],observations:{},history:[]});
  if (nearby.some(e=>e.type==='Catapult')) state.contact=now;
  if (now-state.contact>6) return;

  const battery=squad.filter(u=>u.getTypeName()==='Catapult').length>=4;
  const claims={};
  const marks=memory.filter(e=>e.type==='Catapult' && now-e.seen<=5 && !e.lastPositionCleared && dist(e,center)<28);
  const fireAt={};
  if (battery) for (const gun of squad.filter(u=>u.getTypeName()==='Catapult')) {
    const a=ownSnapshots[id(gun)];
    const targets=marks.filter(e=>P.edge(a,e)>a.minRange);
    targets.sort((l,r)=>Number(P.edge(a,l)>a.range-.5)-Number(P.edge(a,r)>a.range-.5) ||
      (claims[l.id]||0)-(claims[r.id]||0) || l.hp-r.hp || dist(l,a)-dist(r,a) || l.id-r.id);
    if(targets.length) {
      const e=targets[0]; fireAt[a.id]=e; claims[e.id]=(claims[e.id]||0)+1;
    }
  }

  function react() {
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const units=squad.filter(u=>u.getValue('isAlive'));
    if (!units.length) return;
    const origin=scope.getCenterOfUnits(units);
    const foes=scope.getUnits({enemyOf:me}).filter(w=>visibleEnemy(w,tick)&&dist(pos(w),origin)<28);
    if (foes.some(w=>w.getTypeName()!=='Catapult')) return;
    const rocks=estimateCatapultImpacts(foes,units,tick,state);
    for (const u of units) {
      const a=pos(u), speed=u.getEffectiveValue('movementSpeed'), radius=u.getEffectiveValue('radius');
      const near=foes.map(w=>({w,...pos(w)})).sort((l,r)=>dist(a,l)-dist(a,r)||id(l.w)-id(r.w));
      let dest=enemyTarget, target=null, shell=null;
      if (battery && u.getTypeName()==='Catapult' && fireAt[id(u)]) {
        shell=fireAt[id(u)];
        dest=shell;
      }
      if (near.length && !shell) {
        if (battery && u.getTypeName()==='Archer') {
          const e=near[0], range=Math.max(1,e.w.getEffectiveValue('range')-0.5);
          const length=Math.max(0.01,dist(a,e));
          // Maintain a firing line. Each Archer approaches its own nearest contact.
          dest={x:e.x+(a.x-e.x)*range/length,y:e.y+(a.y-e.y)*range/length};
          if(length<u.getEffectiveValue('range')+1)target=e.w;
        } else if (u.getTypeName()==='Catapult') {
          target=near[0].w;
          dest=near[0];
        } else {
          const cluster=near.filter(e=>dist(e,near[0])<6);
          dest={x:cluster.reduce((v,e)=>v+e.x,0)/cluster.length,y:cluster.reduce((v,e)=>v+e.y,0)/cluster.length};
          if (dist(a,dest)<2.8) target=near[0].w;
        }
      }
      const local=rocks.filter(s=>dist(s,a)<=s.ticksToImpact*speed+s.radius+radius+0.7);
      if (local.length) {
        const clearance=(vx,vy,length)=>{
          let margin=Infinity;
          for (const shot of local) {
            const travel=Math.min(length, Math.max(0,shot.ticksToImpact-2)*speed);
            margin=Math.min(margin,Math.hypot(a.x+vx*travel-shot.x,a.y+vy*travel-shot.y)-shot.radius-radius);
          }
          return margin;
        };
        const length=dist(a,dest), divisor=Math.max(0.001,length);
        if (clearance((dest.x-a.x)/divisor,(dest.y-a.y)/divisor,target||shell?0:length)<0.65) {
          let escape=null,best=-Infinity;
          for (let n=0;n<16;n++) {
            const vx=Math.cos(n*Math.PI/8),vy=Math.sin(n*Math.PI/8);
            const q={x:a.x+vx*2.5,y:a.y+vy*2.5};
            if (!scope.positionIsPathable(Math.ceil(q.x),Math.ceil(q.y))) continue;
            const score=Math.min(0.9,clearance(vx,vy,2.5))*8-dist(q,dest);
            if (score>best) {best=score;escape=q;}
          }
          if (escape) {dest=escape;target=null;shell=null;}
        }
      }
      const key=id(u);
      if (shell) {
        if(tick%20<5 || u.getCurrentOrderName()!=='Attack Ground')issueMicroOrder("siege",'Attack Ground',[u],{x:shell.x,y:shell.y});
        state.moves[key]=null;
        continue;
      }
      if (target && u.getCurrentOrderName()==='Attack' && u.getValue('targetUnit')?.id===id(target)) continue;
      if (!target && u.getCurrentOrderName()==='Move' && state.moves[key] &&
          dist(state.moves[key],dest)<0.35 && tick%20>4) continue;
      issueMicroOrder("siege",target?'Attack':'Move',[u],target?{unit:target}:dest);
      state.moves[key]=target?null:dest;
    }
  }
  react();
  for (let ms=100;ms<1000;ms+=100) scope.setTimeout(react,ms);
}
advanceThroughSiege();

}
if(manage(mechScope(scope))==='worker-rush')return 'worker-rush';
(function(scope){
const S=scope.seven;
if(!S)return;
const me=scope.getMyPlayerNumber(), now=scope.getCurrentGameTimeInSec();
const id=u=>u.getUnitID(), byId=(a,b)=>id(a)-id(b);
const pos=u=>({x:u.getX(),y:u.getY()}), dist=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const visibleEnemy=(u,tick)=>!u.isNeutral() && scope.canSeeField(u.getX(),u.getY()) &&
  (!u.getEffectiveValue('isInvisible') || u.getValue('isDetectedUntil')>=tick);
const enemyWrappers=scope.getUnits({enemyOf:me}).filter(e=>visibleEnemy(e,Math.round(now*20))).sort(byId);
if(!enemyWrappers.length)return;
const own=scope.getUnits({player:me}).filter(u=>enemyWrappers.some(e=>dist(pos(u),pos(e))<=14)).sort(byId);
if(!own.some(u=>u.getTypeName()!=='Worker'))return;
const buildings=scope.getBuildings({player:me});
const done=t=>buildings.filter(b=>b.getTypeName()===t && !b.isUnderConstruction());
const companyCrew=own.filter(u=>u.getTypeName()==='Worker' && u.getCurrentOrderName()==='Repair' &&
  own.some(f=>f.getFieldValue('isMechanical') && id(f)===u.getValue('targetUnit')?.id));
const enemyStarts=scope.getArrayOfPlayerNumbers().filter(i=>scope.getTeamNumber(i)!==scope.getMyTeamNumber() &&
  scope.getTeamNumber(i)!==0).map(i=>scope.getStartLocationForPlayerNumber(i)).filter(Boolean);
const legacyEngaged=false;

function commandMixedArmy() {
  const fighters = own.filter(u => id(u)!==S.armyIntel?.id && !S.assignment[id(u)]?.startsWith("patrol:") && (S.mechanicalThreat || u.getTypeId()!=='gyrocraft') && !S.flight?.has(id(u)) && u.getFieldValue('dmg') > 0 && u.getTypeName() !== 'Worker');
  if (fighters.some(u => !['Archer','Catapult'].includes(u.getTypeName()))) S.fieldCompany = true;
  if (!S.fieldCompany) return;
  const contact = enemyWrappers;
  const closest = (unit, targets) => targets.slice().sort((a,b) =>
    dist(pos(unit),pos(a))-dist(pos(unit),pos(b)) || byId(a,b))[0];
  const advance = enemyStarts[0];
  if (!advance) return;
  const wounded = own.filter(u => u.getCurrentHP() < u.getEffectiveValue('hp'));
  const friendlyGuns = fighters.filter(u => u.getTypeName() === 'Gatling Gun');
  const bases=buildings.filter(b=>['Fortress','Castle'].includes(b.getTypeName()));
  if(friendlyGuns.some(g=>bases.every(b=>dist(pos(g),pos(b))>25) &&
    !friendlyGuns.some(other=>id(other)!==id(g) && dist(pos(g),pos(other))<=6) &&
    contact.some(e=>e.getTypeName()==='Wolf' && dist(pos(g),pos(e))<=10)))S.forwardWolfSighting=now;
  const wolfWarning=now-(S.forwardWolfSighting??-200)<100;
  const escorts = friendlyGuns.length ? friendlyGuns : fighters;
  const escort = escorts[Math.floor(escorts.length/2)];
  const boarding = new Set();
  for (const ship of own.filter(u=>!S.antiAirLift&&!S.liftPlan&&u.getTypeName()==='Airship')) {
    const trips = S.transportTrips ||= {};
    if(!trips[id(ship)] && !contact.some(e=>e.getTypeName()==='Catapult')){
      if(escort && dist(pos(ship),pos(escort))>4)scope.order('Move',[ship],pos(escort));
      continue;
    }
    const trip = trips[id(ship)] ||= {stage:'load',start:now};
    const cargo = scope.getLoadedUnits(ship);
    if (trip.stage==='load') {
      const available = friendlyGuns.filter(u=>u.getValue('isActive') && !boarding.has(id(u)));
      const passenger = available.find(u=>id(u)===trip.passenger) || closest(ship,available);
      if (cargo.length>=2 || (cargo.length && now-trip.start>=5)) trip.stage='drop';
      else if (passenger && now-trip.start<10) {
        boarding.add(id(passenger));
        trip.passenger=id(passenger);
        if(dist(pos(ship),pos(passenger))>2) scope.order('Move',[ship],pos(passenger));
        scope.order('Load in',[ship],{unit:passenger});
      }
      else trip.stage=cargo.length?'drop':'support';
    }
    if (trip.stage==='drop') {
      if (!cargo.length) trip.stage='support';
      else {
        const target = closest(ship,contact.filter(e=>e.getTypeName()==='Catapult')) || closest(ship,contact);
        scope.order('Unload',[ship], target ? pos(target) : advance);
      }
    }
    if (trip.stage==='support' && escort && dist(pos(ship),pos(escort))>4) scope.order('Move',[ship],pos(escort));
  }
  // Only assign workers already in the field, keeping miners on their economy orders.
  function serviceMachines() {
    const machines=own.filter(u=>u.getValue('isActive') && u.getFieldValue('isMechanical'));
    const hurt=machines.filter(u=>u.getCurrentHP()<u.getEffectiveValue('hp')-1);
    const assigned=new Map();
    for(const w of companyCrew.filter(u=>u.getValue('isActive'))) {
      const nearby=hurt.filter(u=>dist(pos(w),pos(u))<10);
      function repairPriority(u) {
        return dist(pos(w),pos(u))+2*(assigned.get(id(u))||0)+3*u.getCurrentHP()/u.getEffectiveValue('hp');
      }
      const machine=nearby.sort((a,b)=>repairPriority(a)-repairPriority(b)||byId(a,b))[0];
      if(scope.getGold()>0 && machine) {
        assigned.set(id(machine),(assigned.get(id(machine))||0)+1);
        if(w.getValue('targetUnit')?.id!==id(machine) || w.getCurrentOrderName()!=='Repair')
          scope.order('Repair',[w],{unit:machine});
      } else {
        const buddy=closest(w,machines);
        if(buddy && dist(pos(w),pos(buddy))>2.5) scope.order('Move',[w],pos(buddy));
      }
    }
  }
  if(companyCrew.length) {
    serviceMachines();
    for(const ms of [200,400,600,800]) scope.setTimeout(serviceMachines,ms);
  }
  const shots = new Map();
  const siege = fighters.filter(u=>u.getTypeName()==='Catapult');
  const casts = S.companyCasts ||= {};
  const fieldWorks=done('Advanced Workshop').length>0;
  let spellGold=scope.getGold();
  for (const u of fighters) {
    if (boarding.has(id(u)) || !u.getValue('isActive')) continue;
    const type = u.getTypeName();
    if(legacyEngaged && (type==='Archer' || type==='Catapult')) continue;
    const threats = contact.filter(e => u.getEffectiveValue(e.getFieldValue('isFlying')?'canAttackFlying':'canAttackGround'));
    let foe = closest(u,threats);
    const range = u.getEffectiveValue('range');
    if (type!=='Catapult' && foe && range>1.5) {
      const inRange=threats.filter(e=>dist(pos(e),pos(u))<=range+1);
      let best=-Infinity;
      for(const target of inRange) {
        const hp=target.getCurrentHP()-(shots.get(id(target))||0);
        const score=(['Gyrocraft','Airship'].includes(target.getTypeName())?10:0)+(hp>0?100:0) + (target.getFieldValue('dmg')>0?20:0)
          + (u.getFieldValue('isFlying') && target.getEffectiveValue('canAttackFlying')?8:0)
          - Math.max(hp,0)/target.getEffectiveValue('hp')*8 - dist(pos(u),pos(target));
        if(score>best) {foe=target; best=score;}
      }
      if(inRange.length) shots.set(id(foe),(shots.get(id(foe))||0)+u.getEffectiveValue('dmg'));
    }
    if (type === 'Catapult') {
      let bestScore = 0;
      for(const target of threats) {
        const range = dist(pos(u),pos(target));
        if (range < u.getEffectiveValue('minRange') || range > u.getEffectiveValue('range')+1) continue;
        const radius = u.getEffectiveValue('aoeRadius')+0.35;
        const splash = threats.filter(e=>dist(pos(e),pos(target))<radius).length;
        const friendly = fighters.filter(f=>dist(pos(f),pos(target))<radius).length;
        const score = splash - friendly*1.5 + (target.getTypeName()==='Catapult'?1:0);
        if(score>bestScore) {bestScore=score; foe=target;}
      }
      if(bestScore>0) {
        scope.order('Attack',[u],{unit:foe});
        continue;
      }
      const pursuer=closest(u,threats);
      if(pursuer && dist(pos(u),pos(pursuer))<4.5) {
        const away=dist(pos(u),pos(pursuer)) || 1;
        const step={x:u.getX()+4*(u.getX()-pursuer.getX())/away,y:u.getY()+4*(u.getY()-pursuer.getY())/away};
        if(scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y))) {
          scope.order('Move',[u],step);
          continue;
        }
      }
    }
    if (type === 'Priest' && u.getMana()>=25) {
      const patient = closest(u,wounded.filter(w=>w.getFieldValue('isBiological') && w.getEffectiveValue('hp')-w.getCurrentHP()>35));
      if (patient && dist(pos(u),pos(patient))<=8) {scope.order('Heal',[u],{unit:patient});continue;}
    }
    if(type==='Ballista' && foe && scope.getUpgradeLevel('Ballista Black Powder') &&
       dist(pos(foe),pos(u))<=8 && now-(casts[id(u)]??-20)>=10) {
      const targets=threats.filter(e=>dist(pos(e),pos(u))<=8);
      const score=e=>targets.filter(t=>dist(pos(t),pos(e))<1.5).length-
        own.filter(t=>t.getFieldValue('isFlying') && dist(pos(t),pos(e))<1.5).length;
      const target=targets.sort((a,b)=>score(b)-score(a)||byId(a,b))[0];
      if(score(target)>0) {
        scope.order('Explosive Shot',[u],{unit:target}); casts[id(u)]=now; continue;
      }
    }
    if(type==='Mage' && foe && !foe.getFieldValue('isFlying') && scope.getUpgradeLevel('Research Fireball') &&
       u.getMana()>=55 && dist(pos(foe),pos(u))<=13 && now-(casts[id(u)]??-20)>=3) {
      scope.order('Fireball',[u],pos(foe)); casts[id(u)]=now; continue;
    }
    if(type==='Gatling Gun' && foe?.getTypeName()!=='Raider' && fieldWorks && spellGold>=(companyCrew.length?25:5) && u.getMana()>=10 &&
       foe && !foe.getFieldValue('isFlying') && dist(pos(foe),pos(u))<(wolfWarning && foe.getTypeName()==='Wolf'?8:4) && now-(casts[id(u)]??-20)>=7) {
      scope.order('Drop Caltrops',[u]); spellGold-=5; casts[id(u)]=now; continue;
    }
    if (type === 'Werewolf' && foe && dist(pos(u),pos(foe))<2.6 && now-(casts[id(u)]??-20)>=15) {
      scope.order('Smash',[u]); casts[id(u)]=now; continue;
    }
    if(type==='Gatling Gun' && foe && siege.length && foe.getEffectiveValue('range')<3) {
      const battery=closest(u,siege);
      if(dist(pos(u),pos(battery))>4 && dist(pos(u),pos(foe))>range+1) {
        scope.order('Hold Position',[u]); continue;
      }
    }
    if (foe && type !== 'Catapult') {
      if (u.getValue('targetUnit')?.id!==id(foe) || u.getCurrentOrderName()!=='Attack')
        scope.order('Attack',[u],{unit:foe});
    } else if (u.getCurrentOrderName()!=='AMove') scope.order('AMove',[u],foe ? pos(foe) : advance);
  }
  const skirmishers=fighters.filter(u=>['Gatling Gun','Snake','Gyrocraft','Komodo Dragon','Dragon'].includes(u.getTypeName()));
  function skirmish() {
    const tick=Math.round(scope.getCurrentGameTimeInSec()*20);
    const enemies=scope.getUnits({enemyOf:me}).filter(e=>visibleEnemy(e,tick)).sort(byId);
    if(!enemies.length) return;
    const claims=new Map();
    for(const u of skirmishers) {
      if(!u.getValue('isActive') || boarding.has(id(u))) continue;
      const flying=u.getFieldValue('isFlying'), p=pos(u);
      const radius=u.getEffectiveValue('radius'),range=u.getEffectiveValue('range');
      let target=null, danger=null, targetScore=Infinity, dangerMargin=Infinity;
      for(const e of enemies) {
        const gap=dist(p,pos(e))-radius-e.getEffectiveValue('radius');
        if(e.getEffectiveValue(flying?'canAttackFlying':'canAttackGround') && e.getEffectiveValue('dmg')>0) {
          const margin=gap-e.getEffectiveValue('range');
          if(margin<dangerMargin) {danger=e;dangerMargin=margin;}
        }
        if(gap>range+.2 || !u.getEffectiveValue(e.getFieldValue('isFlying')?'canAttackFlying':'canAttackGround'))continue;
        const hp=e.getCurrentHP()-(claims.get(id(e))||0);
        const score=(hp<=0?10000:0)+(e.getEffectiveValue('dmg')<=0?1000:0)+hp*.05+gap;
        if(score<targetScore) {target=e; targetScore=score;}
      }
      const reload=u.getEffectiveValue('weaponCooldown')-(tick-u.getValue('tickOfLastWeaponFired'));
      if(reload>6 && danger && dangerMargin<1.7 && range>danger.getEffectiveValue('range')+.4) {
        const delta=dist(p,pos(danger))||1;
        const step={x:p.x+2.8*(p.x-danger.getX())/delta,y:p.y+2.8*(p.y-danger.getY())/delta};
        if(step.x>1 && step.y>1 && step.x<scope.getMapWidth()-1 && step.y<scope.getMapHeight()-1 &&
           (flying || scope.positionIsPathable(Math.ceil(step.x),Math.ceil(step.y)))) {
          scope.order('Move',[u],step); continue;
        }
      }
      if(target && reload<=6) {
        claims.set(id(target),(claims.get(id(target))||0)+u.getEffectiveValue('dmg'));
        if(u.getCurrentOrderName()!=='Attack' || u.getValue('targetUnit')?.id!==id(target)) scope.order('Attack',[u],{unit:target});
      }
    }
  }
  if(skirmishers.length && contact.length) {
    for(const ms of [200,400,600,800]) scope.setTimeout(skirmish,ms);
  }
  return true;
}

commandMixedArmy();
})(scope);
(function(scope){
  const me=scope.getMyPlayerNumber(),now=scope.getCurrentGameTimeInSec();
  const guns=scope.getUnits({player:me,type:'Gatling Gun'}).filter(u=>u.getValue('isActive'));
  if(guns.length<3 || !scope.getUnits({player:me,type:'Ballista'}).length)return;
  const enemies=scope.getUnits({enemyOf:me}).filter(e=>!e.isNeutral() && scope.canSeeField(e.getX(),e.getY()));
  const distance=(a,b)=>Math.hypot(a.getX()-b.getX(),a.getY()-b.getY());
  const nearby=enemies.filter(e=>guns.some(g=>distance(g,e)<13));
  const flyers=nearby.filter(e=>e.getTypeName()==='Gyrocraft');
  if(flyers.length>=2 && guns.length>=5)scope.lastMechAirFight=now;
  const elapsed=now-(scope.lastMechAirFight??-100);
  const attackers=nearby.filter(e=>e.getEffectiveValue('dmg')>0);
  if(elapsed<3 || elapsed>65 || attackers.length>2 || attackers.some(e=>e.getTypeName()!=='Archer'))return;
  const enemy=scope.getArrayOfPlayerNumbers().find(n=>scope.getTeamNumber(n)!==0 && scope.getTeamNumber(n)!==scope.getMyTeamNumber());
  if(enemy==null)return;
  const goal=scope.getStartLocationForPlayerNumber(enemy);
  if(!goal)return;
  const group=guns;
  for(const gun of group){
    const archer=enemies.filter(e=>e.getTypeName()==='Archer').sort((a,b)=>distance(gun,a)-distance(gun,b))[0];
    if(archer){
      if(gun.getCurrentOrderName()!=='Attack' || gun.getValue('targetUnit')?.id!==archer.getUnitID())
        scope.order('Attack',[gun],{unit:archer});
    }else scope.order('AMove',[gun],goal);
  }
})(scope);

if(scope.seven?.liftPlan&&scope.seven.flight?.size)// Dedicated Venimech field controller. One transport follows one Catapult.
(function(scope){
  const [mode,style='base']="screen_kite".split('_'),me=scope.getMyPlayerNumber(),S=scope.lift||={pairs:{}};
  const id=u=>u.getUnitID(),type=u=>u.getTypeId(),byId=(a,b)=>id(a)-id(b);
  const pos=u=>({x:u.getX(),y:u.getY()});
  const dist=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
  const aim=scope.getStartLocationForPlayerNumber(scope.getArrayOfPlayerNumbers().find(n=>scope.getTeamNumber(n)!==0&&scope.getTeamNumber(n)!==scope.getMyTeamNumber()));
  function step(u,q,n){
    const p=pos(u),d=dist(p,q)||1;
    return {x:Math.max(2,Math.min(scope.getMapWidth()-2,p.x+n*(q.x-p.x)/d)),
      y:Math.max(2,Math.min(scope.getMapHeight()-2,p.y+n*(q.y-p.y)/d))};
  }
  function move(u,q){
    if(dist(pos(u),q)>.35)scope.order('Move',[u],q);
  }
  function attack(u,v){
    if(u.getCurrentOrderName()!=='Attack'||u.getValue('targetUnit')?.id!==id(v))scope.order('Attack',[u],{unit:v});
  }
  function update(){
    const t=Math.round(scope.getCurrentGameTimeInSec()*20);
    const ours=scope.getUnits({player:me}).sort(byId);
    const foes=scope.getUnits({enemyOf:me}).filter(u=>!u.isNeutral()&&!u.getFieldValue("isFlying")&&scope.canSeeField(u.getX(),u.getY())).sort(byId);
    const cats=ours.filter(u=>type(u)==='catapult'),ships=ours.filter(u=>type(u)==='airship');
    const guns=ours.filter(u=>type(u)==='gatlinggun');
    const nearest=(u,list)=>list.reduce((a,b)=>!a||dist(pos(u),pos(b))<dist(pos(u),pos(a))?b:a,null);
    // Sustained contact at the supply cap should eventually force a fight.
    const plan=scope.seven.debug;
    const commit=scope.seven.launched && plan?.supply>=145 && plan.gold>=3000 &&
      plan.commander.combatSupply>=100 && scope.seven.firstAttackAt*20<t-2400;
    const managed=u=>id(u)!==scope.seven.armyIntel?.id && scope.seven.flight.has(id(u));
    const taken=new Set(),board=new Set();
    for(const ship of ships){
      const k=id(ship),cargo=scope.getLoadedUnits(ship);
      const pair=S.pairs[k]||={};
      if(cargo.length){
        taken.add(id(cargo[0]));
        if(!pair.loaded){
          pair.last=cargo[0].getValue('tickOfLastWeaponFired');
          pair.loaded=t;
          const foe=nearest(ship,foes);
          const dir=foe?pos(foe):aim;
          const gap=dist(pos(ship),dir);
          const pull=mode==='instant'?0:mode==='forward'?-3:mode==='short'?1.8:mode==='long'?5:
            mode==='range'?Math.min(5,Math.max(1,11-gap)):3.5;
          pair.drop=step(ship,dir,-pull);
        }
        if(t-pair.loaded>=28||dist(pos(ship),pair.drop)<.55)scope.order('Unload',[ship],pos(ship));
        else move(ship,pair.drop);
        continue;
      }
      pair.loaded=0;
      let cat=cats.find(u=>id(u)===pair.key&&!taken.has(id(u)));
      if(!cat)cat=nearest(ship,cats.filter(u=>!taken.has(id(u))));
      if(!cat)continue;
      pair.key=id(cat);taken.add(id(cat));
      if(mode==='idle')continue;
      if(mode==='shadow'){move(ship,pos(cat));continue;}
      const since=t-cat.getValue('tickOfLastWeaponFired'),near=nearest(cat,foes);
      const danger=near&&dist(pos(cat),pos(near))<6;
      const needsLift=mode==='save' ? danger||cat.getCurrentHP()<210 :
        mode==='screen' ? near&&dist(pos(cat),pos(near))<9 : true;
      if(managed(cat) && dist(pos(ship),pos(cat))<4 && mode!=='scout' && needsLift && since<=24 && pair.last!==cat.getValue('tickOfLastWeaponFired') && (mode!=='rescue'||danger||cat.getCurrentHP()<165)){
        board.add(id(cat));
        scope.order('Load in',[ship],{unit:cat});
      }
      if((mode==='screen'||mode==='scout') && near && !board.has(id(cat)))move(ship,step(cat,pos(near),1.7));
      else move(ship,pos(cat));
    }
    const claims={};
    for(const cat of cats){
      if(!managed(cat)||board.has(id(cat)))continue;
      const p=pos(cat),near=nearest(cat,foes),age=t-cat.getValue('tickOfLastWeaponFired');
      if(!near||dist(p,pos(near))>16)continue;
      if(age<35&&dist(p,pos(near))<(style==='kite'?11:style==='stand'?5:8)){move(cat,step(cat,pos(near),-3));continue;}
      if(style==='slide'&&age<40){
        const q=pos(near),dx=q.x-p.x,dy=q.y-p.y;
        const side=(id(cat)%2?1:-1);
        move(cat,step(cat,{x:p.x+dy*side,y:p.y-dx*side},3));continue;
      }
      if(cat.getValue('hitCycle')>0&&cat.getValue('lastAttackingTick')>=t-2&&age>=40)continue;
      let best,score=-Infinity;
      for(const e of foes){
        const d=dist(p,pos(e));
        if(d<5.6||d>11.1)continue;
        const value=(type(e)==='catapult'?15:0)-d-(claims[id(e)]||0)*1.5-e.getCurrentHP()*.01;
        if(value>score){best=e;score=value;}
      }
      if(best){claims[id(best)]=(claims[id(best)]||0)+1;attack(cat,best);}
      else if(dist(p,pos(near))<5.6)move(cat,step(cat,pos(near),-3));
      else move(cat,pos(near));
    }
    for(const gun of guns){
      if(!managed(gun))continue;
      const e=nearest(gun,foes);
      if(!e||dist(pos(gun),pos(e))>16)continue;
      const d=dist(pos(gun),pos(e));
      if(commit||d<4.2||cats.length<3||style==='rush'||(style==='stand'&&d<7))attack(gun,e);
      else {
        const cat=nearest(gun,cats);
        if(cat&&dist(pos(gun),pos(cat))>2)move(gun,pos(cat));
        else if(gun.getCurrentOrderName()!=='Hold Position')scope.order('Hold Position',[gun]);
      }
    }
  }
  update();
  for(let ms=200;ms<1000;ms+=200)scope.setTimeout(update,ms);
})(scope);

// Use the reload window for a short pickup and release on loss of vision.
(function(scope){
 const S=scope.seven,me=scope.getMyPlayerNumber(),id=u=>u.getUnitID();
 if(!S?.antiAirLift)return;
 const pairs=S.airPairs||={};
 const p=u=>({x:u.getX(),y:u.getY()}),d=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
 function fly(){
  const t=Math.round(scope.getCurrentGameTimeInSec()*20);
  const units=scope.getUnits({player:me});
  const guns=units.filter(u=>u.getTypeId()==='ballista'&&u.getValue('isActive'));
  const foes=scope.getUnits({enemyOf:me}).filter(u=>u.getTypeId()==='dragon'&&scope.canSeeField(u.getX(),u.getY()));
  const taken=new Set();
  for(const ship of units.filter(u=>u.getTypeId()==='airship')){
   const pos=p(ship),pair=pairs[id(ship)]||={};
   if(scope.getLoadedUnits(ship).length){
    pair.loaded??=t;
    if(!pair.drop||!foes.length||t-pair.loaded>=12||d(pos,pair.drop)<.7)scope.order('Unload',[ship],pos);
    else scope.order('Move',[ship],pair.drop);
    continue;
   }
   delete pair.loaded;
   const options=guns.filter(u=>!taken.has(id(u))).sort((a,b)=>d(p(a),pos)-d(p(b),pos)||id(a)-id(b));
   const gun=options.filter(u=>d(pos,p(u))<6).sort((a,b)=>a.getCurrentHP()-b.getCurrentHP())[0]||options[0];
   if(!gun)continue;
   taken.add(id(gun));
   const q=p(gun),enemy=foes.map(p).sort((a,b)=>d(q,a)-d(q,b))[0];
   const elapsed=t-gun.getValue('tickOfLastWeaponFired');
   if(enemy&&d(q,enemy)<8&&d(q,pos)<4&&elapsed>=6&&elapsed<32){
    const scale=3/Math.max(.1,d(q,enemy));
    const drop={x:q.x+(q.x-enemy.x)*scale,y:q.y+(q.y-enemy.y)*scale};
    if(drop.x>1&&drop.y>1&&drop.x<scope.getMapWidth()-1&&drop.y<scope.getMapHeight()-1&&
       scope.positionIsPathable(Math.ceil(drop.x),Math.ceil(drop.y))){
     pair.drop=drop;scope.order('Load in',[ship],{unit:gun});continue;
    }
   }
   if(d(pos,q)>1.5)scope.order('Move',[ship],q);
  }
 }
 fly();for(let ms=200;ms<1000;ms+=200)scope.setTimeout(fly,ms);
})(scope);

}