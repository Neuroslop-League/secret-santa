import { randomInt } from 'node:crypto';

// Content is deliberately local and contains no executable markup. Answer keys
// never leave this module and rewards are committed with their final state.
// One privately selected question per subject for each challenge.
const bank = [
 [
  {ru:'Решите уравнение: 3x − 7 = 11. Найдите x.',en:'Solve 3x − 7 = 11. Find x.',options:['4','6','8'],answer:1},
  {ru:'Товар стоил 800 рублей. После скидки 15% найдите цену в рублях.',en:'An item cost 800 roubles. Find its price after a 15% discount.',options:['680','720','740'],answer:0},
  {ru:'Симметричную монету подбрасывают дважды. Найдите вероятность двух орлов.',en:'A fair coin is tossed twice. Find the probability of two heads.',options:['0,5','0,25','0,75'],answer:1},
  {ru:'Найдите значение выражения: 18 − 3 · 4.',en:'Find the value of 18 − 3 × 4.',options:['6','12','60'],answer:0},
  {ru:'Решите уравнение 5x = 35. Найдите x.',en:'Solve 5x = 35. Find x.',options:['5','7','30'],answer:1},
  {ru:'Билет стоил 500 рублей. Цена выросла на 20%. Найдите новую цену в рублях.',en:'A ticket cost 500 roubles. Its price rose by 20%. Find the new price in roubles.',options:['520','600','700'],answer:1},
  {ru:'В коробке 3 красных и 7 синих шаров. Наугад достают один шар. Найдите вероятность, что он красный.',en:'A box contains 3 red and 7 blue balls. One is drawn at random. Find the probability that it is red.',options:['0,3','0,7','0,4'],answer:0},
  {ru:'Прямоугольник имеет стороны 3 и 7. Найдите его площадь.',en:'A rectangle has sides 3 and 7. Find its area.',options:['10','20','21'],answer:2},
  {ru:'Поезд прошёл 180 км за 3 часа с постоянной скоростью. Найдите скорость в км/ч.',en:'A train travelled 180 km in 3 hours at constant speed. Find its speed in km/h.',options:['30','60','90'],answer:1},
  {ru:'Найдите среднее арифметическое чисел 2, 6 и 10.',en:'Find the arithmetic mean of 2, 6 and 10.',options:['4','6','9'],answer:1},
 ],
 [
  {ru:'История: в каком году началась Великая Отечественная война?',en:'History: in which year did the German invasion of the USSR begin?',options:['1939','1941','1945'],answer:1},
  {ru:'История: в каком веке Пётр I стал императором России?',en:'History: in which century did Peter I become emperor of Russia?',options:['XVII','XVIII','XIX'],answer:1},
  {ru:'История: в каком году был подписан Манифест об отмене крепостного права в России?',en:'History: in which year was the emancipation of serfs in Russia proclaimed?',options:['1812','1861','1905'],answer:1},
  {ru:'История: в каком году началась Вторая мировая война?',en:'History: in which year did the Second World War begin?',options:['1939','1941','1945'],answer:0},
  {ru:'История: в каком году завершилась Вторая мировая война?',en:'History: in which year did the Second World War end?',options:['1943','1945','1949'],answer:1},
  {ru:'История: в каком году началась Отечественная война против Наполеона?',en:'History: in which year did Napoleon invade Russia?',options:['1709','1812','1914'],answer:1},
  {ru:'История: в каком году Юрий Гагарин совершил первый полёт человека в космос?',en:'History: in which year did Yuri Gagarin make the first human spaceflight?',options:['1957','1961','1969'],answer:1},
  {ru:'История: в каком веке произошло Крещение Руси в 988 году?',en:'History: in which century did the Christianisation of Rus take place in 988?',options:['IX','X','XI'],answer:1},
  {ru:'История: в каком году произошла Куликовская битва?',en:'History: in which year was the Battle of Kulikovo fought?',options:['1242','1380','1480'],answer:1},
  {ru:'История: в каком году Москва впервые упоминается в летописи?',en:'History: in which year was Moscow first mentioned in chronicles?',options:['1147','1240','1380'],answer:0},
 ],
 [
  {ru:'Физика: тело движется со скоростью 5 м/с в течение 4 с. Найдите путь в метрах.',en:'Physics: an object travels at 5 m/s for 4 s. Find the distance in metres.',options:['9','20','1,25'],answer:1},
  {ru:'Физика: напряжение 12 В, сопротивление 4 Ом. Найдите силу тока в амперах.',en:'Physics: voltage is 12 V and resistance is 4 Ω. Find the current in amperes.',options:['3','8','48'],answer:0},
  {ru:'Физика: равнодействующая сил 10 Н действует на тело массой 2 кг. Найдите ускорение в м/с².',en:'Physics: a net force of 10 N acts on a 2 kg body. Find acceleration in m/s².',options:['20','5','0,2'],answer:1},
  {ru:'Физика: тело движется равномерно со скоростью 6 м/с. Какой путь в метрах оно пройдёт за 5 с?',en:'Physics: an object travels at a constant speed of 6 m/s. How far in metres does it travel in 5 s?',options:['11','30','1,2'],answer:1},
  {ru:'Физика: ток 2 А течёт через резистор сопротивлением 5 Ом. Найдите напряжение в вольтах.',en:'Physics: a 2 A current flows through a 5 Ω resistor. Find the voltage in volts.',options:['2,5','7','10'],answer:2},
  {ru:'Физика: масса тела 3 кг, ускорение свободного падения 10 м/с². Найдите силу тяжести в ньютонах.',en:'Physics: a body has mass 3 kg and gravitational acceleration is 10 m/s². Find its weight in newtons.',options:['3','13','30'],answer:2},
  {ru:'Физика: сила 20 Н совершает работу 100 Дж вдоль перемещения. Найдите перемещение в метрах.',en:'Physics: a force of 20 N does 100 J of work in the direction of motion. Find the displacement in metres.',options:['5','80','120'],answer:0},
  {ru:'Физика: за 4 с через проводник прошёл заряд 8 Кл. Найдите силу тока в амперах.',en:'Physics: a charge of 8 C passes through a conductor in 4 s. Find the current in amperes.',options:['0,5','2','32'],answer:1},
  {ru:'Физика: тело массой 2 кг занимает объём 0,001 м³. Найдите плотность в кг/м³.',en:'Physics: a 2 kg body occupies 0.001 m³. Find its density in kg/m³.',options:['200','2000','20000'],answer:1},
  {ru:'Физика: частота колебаний 5 Гц. Найдите период в секундах.',en:'Physics: the frequency of oscillation is 5 Hz. Find the period in seconds.',options:['0,2','5','25'],answer:0},
 ],
];
const templates = {
  ru:['На тебя высыпали ведро снега! Защити свою честь.','Твою ёлку украсили сосульками вверх ногами!','В твои варежки спрятали снежки!','На твою шапку приземлился сугроб!','Твой подарок заколдовали снежным заклинанием!','Твою тропинку завалили мандаринами!'],
  en:['A bucket of snow has been tipped over you! Defend your honour.','Your tree has been decorated with upside-down icicles!','Snowballs were hidden in your mittens!','A snowdrift landed on your hat!','A snow spell has been cast on your present!','Your path has been covered in tangerines!'],
};
const thresholds = [0,5,15,30,50];
const levelFor = balance => thresholds.filter(n=>balance>=n).length;
const err=(status,code='api.invalidData')=>Object.assign(new Error(code),{status,code});
const normalize = s => String(s).normalize('NFKC').toLocaleLowerCase('ru').replace(/ё/g,'е').replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ');
function near(a,b) {
  a=normalize(a);b=normalize(b); if(!a || !b) return false;
  if(a===b)return true;
  if(Math.max(a.length,b.length)<5 || Math.abs(a.length-b.length)>1)return false;
  let i=0,j=0,edits=0; while(i<a.length && j<b.length){if(a[i]===b[j]){i++;j++;}else {if(++edits>1)return false;if(a.length>=b.length)i++;if(b.length>=a.length)j++;}}
  return edits + (a.length-i) + (b.length-j) <= 1;
}
const text=(value,max)=>{if(typeof value!=='string' || !value.trim() || value.trim().length>max)throw err(400);return value.trim();};
export function createActivities({db,q,all,run}) {
  function member(group,user){if(!q('SELECT 1 AS ok FROM members WHERE group_id=? AND user_id=?',group,user))throw err(404,'api.notFound');}
  function account(group,user){run('INSERT OR IGNORE INTO activity_accounts(group_id,user_id) VALUES(?,?)',group,user);return q('SELECT * FROM activity_accounts WHERE group_id=? AND user_id=?',group,user);}
  function reward(group,user,n){const a=account(group,user);run('UPDATE activity_accounts SET balance=?,tree_level=? WHERE group_id=? AND user_id=?',a.balance+n,levelFor(a.balance+n),group,user);}
  function target(group,user,id){if(!Number.isSafeInteger(id)||id===user)throw err(400);member(group,id);}
  function item(group,id,kind,user){if(!Number.isSafeInteger(id))throw err(400);const row=q('SELECT * FROM activities WHERE id=? AND group_id=? AND kind=?',id,group,kind);if(!row || (row.from_id!==user && row.to_id!==user))throw err(404,'api.notFound');return {...row,data:JSON.parse(row.data)};}
  function save(row){run('UPDATE activities SET status=?,data=? WHERE id=?',row.status,JSON.stringify(row.data),row.id);}
  function create(group,user,to,kind,data){target(group,user,to);if(q("SELECT count(*) AS n FROM activities WHERE group_id=? AND from_id=? AND to_id=? AND kind=? AND status IN ('pending','active')",group,user,to,kind).n>=3)throw err(409);run('INSERT INTO activities(group_id,kind,from_id,to_id,data,created_at) VALUES(?,?,?,?,?,?)',group,kind,user,to,JSON.stringify(data),Date.now());}
  function view(group,user,locale='ru') {
    member(group,user);const lang=locale==='en'?'en':'ru', a=account(group,user);
    const leaderboard=all('SELECT m.user_id AS id,m.name,COALESCE(a.balance,0) AS balance,COALESCE(a.tree_level,1) AS tree_level FROM members m LEFT JOIN activity_accounts a ON a.group_id=m.group_id AND a.user_id=m.user_id WHERE m.group_id=? ORDER BY balance DESC,m.name',group);
    const rows=all(`SELECT * FROM activities WHERE group_id=? AND (from_id=? OR to_id=?) AND
      (status IN ('pending','active') OR id IN (SELECT id FROM activities WHERE group_id=? AND (from_id=? OR to_id=?) AND status NOT IN ('pending','active') ORDER BY id DESC LIMIT 100)) ORDER BY id DESC`,
      group,user,user,group,user,user).map(x=>({...x,data:JSON.parse(x.data)}));
    return {balance:a.balance,tree_level:a.tree_level,next_tree_cost:thresholds[a.tree_level]??null,leaderboard,taunt_templates:templates[lang].map((t,id)=>({id,text:t})),
      riddles:rows.filter(x=>x.kind==='riddle').map(x=>({id:x.id,from_id:x.from_id,to_id:x.to_id,question:x.data.question,status:x.status,attempts_left:x.data.attempts_left})),
      taunts:rows.filter(x=>x.kind==='taunt').map(x=>({id:x.id,from_id:x.from_id,to_id:x.to_id,text:templates[lang][x.data.template],status:x.status,questions:x.to_id===user && x.status==='pending'?x.data.question_ids.map((index,subject)=>({question:bank[subject][index][lang],options:bank[subject][index].options.map(option=>lang==='en'?option.replace(',','.'):option)})):null,results:x.to_id===user && Array.isArray(x.data.selected_answers) && Array.isArray(x.data.question_ids)?x.data.question_ids.map((index,subject)=>({question:bank[subject][index][lang],options:bank[subject][index].options.map(option=>lang==='en'?option.replace(',','.'):option),selected:x.data.selected_answers[subject],correct:bank[subject][index].answer})):null})),
      fights:rows.filter(x=>x.kind==='fight').map(x=>({id:x.id,from_id:x.from_id,to_id:x.to_id,status:x.status,phase:x.data.phase||null,turn_id:x.data.turn_id||null,from_hits:x.data.from_hits,to_hits:x.data.to_hits,winner_id:x.data.winner_id||null,last_move:x.data.last_move||null}))};
  }
  function act(group,user,input,locale='ru') {
    member(group,user); if(!input || typeof input!=='object')throw err(400);
    db.exec('BEGIN IMMEDIATE');try {
      switch(input.action){
        
        case 'riddle_create': {const question=text(input.question,300);if(!Array.isArray(input.answers)||input.answers.length<1||input.answers.length>5)throw err(400);const answers=input.answers.map(x=>text(x,100));if(answers.some(x=>!normalize(x)))throw err(400);create(group,user,input.to_id,'riddle',{question,answers,attempts_left:3});break;}
        case 'riddle_guess': {const row=item(group,input.id,'riddle',user);if(row.to_id!==user || row.status!=='pending')throw err(409);const answer=text(input.answer,100);if(row.data.answers.some(x=>near(x,answer))){row.status='solved';reward(group,user,5);}else if(--row.data.attempts_left<=0)row.status='failed';save(row);break;}
        case 'taunt_create': {create(group,user,input.to_id,'taunt',{template:randomInt(templates.ru.length),question_ids:bank.map(subject=>randomInt(subject.length))});break;}
        case 'taunt_answer': {const row=item(group,input.id,'taunt',user);if(row.to_id!==user || row.status!=='pending')throw err(409);if(!Array.isArray(input.answers)||input.answers.length!==3||input.answers.some(x=>!Number.isInteger(x)||x<0||x>2))throw err(400);row.data.selected_answers=[...input.answers];if(row.data.question_ids.every((index,i)=>bank[i][index].answer===input.answers[i])){row.status='defended';reward(group,user,3);}else{row.status='failed';reward(group,row.from_id,3);}save(row);break;}
        case 'taunt_decline': {const row=item(group,input.id,'taunt',user);if(row.to_id!==user||row.status!=='pending')throw err(409);row.status='declined';reward(group,row.from_id,3);save(row);break;}
        case 'fight_create':create(group,user,input.to_id,'fight',{phase:null,turn_id:null,from_hits:0,to_hits:0});break;
        case 'fight_accept': {const row=item(group,input.id,'fight',user);if(row.to_id!==user||row.status!=='pending')throw err(409);row.status='active';row.data.phase='hit';row.data.turn_id=row.from_id;save(row);break;}
        case 'fight_hit': {const row=item(group,input.id,'fight',user);if(row.status!=='active'||row.data.phase!=='hit'||row.data.turn_id!==user)throw err(409);if(!Number.isInteger(input.lane)||input.lane<0||input.lane>2)throw err(400);row.data.lane=input.lane;row.data.phase='dodge';row.data.turn_id=user===row.from_id?row.to_id:row.from_id;save(row);break;}
        case 'fight_dodge': {const row=item(group,input.id,'fight',user);if(row.status!=='active'||row.data.phase!=='dodge'||row.data.turn_id!==user)throw err(409);if(!Number.isInteger(input.lane)||input.lane<0||input.lane>2)throw err(400);const attacker=user===row.from_id?row.to_id:row.from_id;row.data.last_move={attacker_id:attacker,hit_lane:row.data.lane,dodge_lane:input.lane,hit:input.lane!==row.data.lane};if(input.lane!==row.data.lane){const key=attacker===row.from_id?'from_hits':'to_hits';row.data[key]++;if(row.data[key]>=3){row.status='finished';row.data.winner_id=attacker;reward(group,attacker,5);}}delete row.data.lane;row.data.phase=row.status==='active'?'hit':null;row.data.turn_id=row.status==='active'?user:null;save(row);break;}
        default:throw err(400);
      }
      db.exec('COMMIT');
    } catch(e){db.exec('ROLLBACK');throw e;}
    return view(group,user,locale);
  }
  return {view,act};
}
