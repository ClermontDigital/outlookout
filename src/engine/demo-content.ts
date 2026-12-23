// Words for the sample mailbox. Everyone and everything here is invented, and every address is under .example.
// {a|b} picks one; $site, $job, $first (the other person's first name) and $n (a small number) are filled in.

import type { DirectoryPerson } from '../shared/types.ts';

export interface Person { name: string; address: string; role: string; company: string; phone: string }
const team = (name: string, user: string, role: string, phone: string): Person => ({ name, address: `${user}@harrowfinch.example`, role, company: 'Harrow & Finch Surveyors', phone });
const other = (name: string, address: string, role: string, company: string, phone: string): Person => ({ name, address, role, company, phone });

export const PEOPLE = {
  me: team('Robin Finch', 'you', 'Director, Registered Surveyor', '0491 570 006'),
  marg: team('Marguerite Harrow', 'marguerite', 'Principal Surveyor', '0491 570 156'),
  tobias: team('Tobias Wrenfield', 'tobias', 'Senior Surveyor', '0491 570 157'),
  priya: team('Priya Nandakumar-Lowe', 'priya', 'Survey Manager', '0491 570 158'),
  callum: team('Callum Dray', 'callum', 'Field Technician', '0491 570 159'),
  noor: team('Noor Haddadin', 'noor', 'CAD Drafter', '0491 570 110'),
  bettina: team('Bettina Quill', 'bettina', 'Office Manager', '(02) 5550 0140'),
  wes: team('Wes Tarrant', 'wes', 'Graduate Surveyor', '0491 570 313'),
  ines: other('Ines Calloway', 'ines@callowayrural.example', 'Owner', 'Calloway Rural', '0491 570 737'),
  des: other('Desmond Pike', 'des@pikebuilders.example', 'Director', 'Pike & Daughters Builders', '0491 571 266'),
  helena: other('Helena Osei-Grant', 'helena.oseigrant@wirrabelshire.example', 'Senior Planner', 'Wirrabel Shire Council', '(02) 5550 0171'),
  lachlan: other('Lachlan Verity', 'lachlan@veritytownplanning.example', 'Town Planner', 'Verity Town Planning', '0491 571 491'),
  yuki: other('種村 由紀 (Yuki Tanemura)', 'yuki@tanemura-architects.example', 'Architect', 'Tanemura Architects', '0491 571 804'),
  mateo: other('Mateo Quintanilla', 'mateo@quintanillastructural.example', 'Structural Engineer', 'Quintanilla Structural', '0491 572 549'),
  amelie: other('Amélie Rousselot', 'amelie@rousselot-geotech.example', 'Geotechnical Engineer', 'Rousselot Geotech', '0491 572 665'),
  grace: other('Grace Oyelaran', 'grace@oyelaranconveyancing.example', 'Conveyancer', 'Oyelaran Conveyancing', '(02) 5550 0163'),
  hamish: other('Hamish Strand', 'hamish@strandcivil.example', 'Project Manager', 'Strand Civil', '0491 572 983'),
  tessa: other('Tessa Marchbank', 'tessa@riverbendestate.example', 'Development Manager', 'Riverbend Estate', '0491 573 770'),
  bruno: other('Bruno Kettleworth', 'bruno@kettleworthfencing.example', 'Owner', 'Kettleworth Fencing', '0491 573 087'),
  odette: other('Odette Farr', 'odette@plumblinesupply.example', 'Account Manager', 'Plumbline Instrument Supply', '(02) 5550 0188'),
  ravi: other('Ravi Senaratne', 'ravi@kestrelridgehire.example', 'Bookings', 'Kestrel Ridge Vehicle Hire', '(02) 5550 0192'),
  freya: other('Freya Lindqvist-Moss', 'freya@corrigalchamber.example', 'Events Coordinator', 'Corrigal Chamber of Commerce', '(02) 5550 0126'),
  owen: other('Owen Tregarth', 'owen@butterfactory.example', 'Heritage Trust Secretary', 'Old Butter Factory Trust', '0491 574 118'),
  sal: other('Salote Vainikolo', 'salote@corrigalprimary.example', 'Principal', 'Corrigal Primary School', '(02) 5550 0115'),
} satisfies Record<string, Person>;
export type Who = keyof typeof PEOPLE;

type Colleague = Omit<DirectoryPerson, 'accountId'>;
const listed = (name: string, user: string, title: string, department: string, office: string, ...phones: string[]): Colleague => ({ id: user, name, address: `${user}@harrowfinch.example`, title, department, office, company: 'Harrow & Finch Surveyors', phones: phones.map(number => ({ label: number.startsWith('(') ? 'Work' : 'Mobile', number })) });
const DESKS: Partial<Record<Who, [department: string, office: string]>> = { me: ['Partners', 'Corrigal, upstairs'], marg: ['Partners', 'Corrigal, upstairs'], tobias: ['Cadastral', 'Corrigal, front room'], priya: ['Operations', 'Corrigal, upstairs'], callum: ['Field', 'Corrigal, the shed'], noor: ['Drafting', 'Corrigal, front room'], bettina: ['Office', 'Corrigal, front desk'], wes: ['Field', 'Corrigal, the shed'] };
/** Everyone at the surveying firm, for its directory. Most of these people are only there, not among the contacts. */
export const COLLEAGUES: Colleague[] = [
  ...Object.entries(DESKS).map(([who, [department, office]]) => { const p = PEOPLE[who as Who]; return listed(p.name, p.address.split('@')[0]!, p.role, department, office, p.phone); }),
  listed('Adelaide Brisco', 'adelaide', 'Accounts and Payroll', 'Office', 'Corrigal, upstairs', '(02) 5550 0141'),
  listed('Jonah Petrakis', 'jonah', 'Hydrographic Surveyor', 'Field', 'Port Merrin', '0491 575 789', '(02) 5550 0152'),
  // Two people with the same name, as happens.
  listed('Kit Lambourne', 'kit', 'Field Technician', 'Field', 'Corrigal, the shed', '0491 576 398'), listed('Kit Lambourne', 'kit.lambourne', 'Contracts Lawyer', 'Office', 'Port Merrin', '(02) 5550 0153'),
  listed('ليلى منصور (Layla Mansour)', 'layla', 'Remote Sensing Analyst', 'Drafting', 'Port Merrin', '0491 576 801'),
  listed('Zoltán Kerekes', 'zoltan', 'Acting Regional Manager, Coastal and Estuarine Surveys, Pipelines, Easements and Native Vegetation', 'Coastal Surveys and Environmental Compliance', 'Port Merrin', '0491 577 426'),
  listed('Meeting room, Port Merrin', 'room.merrin', '', '', 'Port Merrin, ground floor'),
];

export interface Job { job: string; site: string; client: Who }
export const JOBS: Job[] = [
  { job: '2614', site: 'Calloway subdivision', client: 'ines' }, { job: '2609', site: 'Riverbend Estate Stage 3', client: 'tessa' },
  { job: '2611', site: '14 Saleyards Road', client: 'des' }, { job: '2617', site: 'Corrigal Primary hall', client: 'yuki' },
  { job: '2619', site: 'Old Butter Factory', client: 'lachlan' }, { job: '2621', site: 'Wattle Creek bridge', client: 'hamish' },
  { job: '2623', site: 'Lot 8 Quarry Lane', client: 'grace' }, { job: '2626', site: 'Mill Street townhouses', client: 'des' },
  { job: '2602', site: 'Hillgrove water main', client: 'hamish' }, { job: '2598', site: 'Kettle Creek boundary', client: 'bruno' },
  { job: '2605', site: '3 Observatory Hill', client: 'grace' }, { job: '2612', site: 'Showground drainage', client: 'helena' },
  { job: '2624', site: 'Tannery Lane easement', client: 'lachlan' }, { job: '2607', site: 'Riverbend Estate Stage 2', client: 'tessa' },
];

/** A conversation. Each line is [who, text]; 'them' is the client for the job. */
export interface Script { subject: string; lines: [who: Who | 'them', text: string][]; files?: Record<number, string>; flag?: number; category?: string; high?: boolean }

export const SCRIPTS: Script[] = [
  { subject: '$site: peg-out dates', category: 'Green category', lines: [
    ['them', "Hi Robin,\n\nWe're getting organised for {next week|the week after next} and I need to know when your crew can peg out $site. The {excavator|earthworks contractor} is booked for Thursday, so any time before then would suit.\n\nIs that doable?"],
    ['me', "Hi $first,\n\nCallum and Wes can be there {Tuesday|Wednesday} from 7:30. Could you make sure the {front gate is unlocked|stockpile near the east boundary is moved}? It sits right on top of two of our marks.\n\nWe'll leave timber pegs with pink tape at each corner and email a sketch the same afternoon."],
    ['them', "Perfect. Gate will be open and I'll have the {stockpile|pallets} shifted by Monday night. Thanks for fitting us in."] ] },
  { subject: 'Contour plan for $site', files: { 0: 'contour' }, lines: [
    ['noor', "Robin,\n\nThe contour plan for $site is attached for checking. Contours are at 0.25 m and the levels are on AHD from the {mark at the culvert|benchmark by the old bridge}.\n\nTwo things to look at:\n- the batter near the {northern|western} fence looks steeper than the notes suggest\n- I left out the spot levels on the driveway because they crowded the drawing\n\nOnce you're happy I'll issue it as PDF and DWG."],
    ['me', "Looks good, Noor. The batter is right, I remember nearly sliding down it. Please put three spot levels back on the driveway (top, middle, crossover) and then issue it to the client."],
    ['noor', "Done and issued. Revision B is in the job folder."] ] },
  { subject: 'Quote request: $site', lines: [
    ['them', "Hello,\n\nCould you give us a price for a {detail and level survey|boundary identification survey} at $site? We need it for the {development application|design team}, ideally {by the end of the month|within three weeks}.\n\nThe title plan is old and nobody can find the corner pegs."],
    ['me', "Hi $first,\n\nThanks for thinking of us. Our fee would be \$$n,850 plus GST. That covers the title search, a day in the field, and a plan in PDF and DWG.\n\nAllow two weeks from your go-ahead. If the original pegs really are gone we may need to reinstate up to four marks, which is included.\n\nHappy to talk it through if that's easier."],
    ['them', "That's fine, please go ahead. Send the paperwork to me and I'll sign it today."],
    ['me', "Great, the engagement letter is on its way from Bettina. We've pencilled in the field work for {next Tuesday|Monday week}."] ] },
  { subject: 'Question about the easement at $site', flag: 0, lines: [
    ['them', "Robin,\n\nThe {drainage|electricity} easement at $site is shown as 3 metres wide on your plan, but the {title|original deposited plan} says 10 links. Which one should we be working to?"],
    ['me', "Good question. Ten links is 2.012 metres, and that's what is legally on the title. The 3 metres is what the {council|electricity co-op} asks people to keep clear in practice.\n\nBuild to the 3 metre line and nobody will ever argue with you. I'll add a note to the plan so this doesn't come up again."],
    ['them', "Makes sense. Thanks for the quick answer."] ] },
  { subject: 'Site access at $site this week', lines: [
    ['callum', "Morning,\n\nTried to get into $site today. The {side gate has a new padlock|track is under water past the second cattle grid} so we did the control marks from the road and will have to come back for the rest.\n\nWe've got about {half a day|three hours} left out there."],
    ['me', "Thanks Callum. I'll ring $client_first and sort it out. Can you slot it in on {Thursday|Friday} morning?"],
    ['callum', "Friday works. We'll take the {drone|long poles} as well and finish the back paddock in one go."] ] },
  { subject: 'Draft plan of subdivision, $site', files: { 0: 'plan' }, flag: 0, category: 'Orange category', lines: [
    ['them', "Hi Robin,\n\nI've marked up the draft plan for $site. Mostly small things:\n- lot $n has the wrong area in the table\n- the splay corner should be 4 x 4 metres\n- can the north point go in the top right?\n\nWe're aiming to lodge on Friday if you can turn it around."],
    ['me', "Thanks $first. All three are easy fixes and Noor is on them now. You'll have the corrected plan by {lunchtime tomorrow|close of business}."],
    ['them', "Fantastic. I'll let the client know we're on track."] ] },
  { subject: 'Levels at $site don\'t agree', category: 'Red category', high: true, lines: [
    ['tobias', "Robin, can you look at something before this goes any further.\n\nThe levels we took at $site on {Monday|Wednesday} are 42 mm lower than the {council's mark|engineer's drawing}. I've been through the booking sheets twice and our loop closes to 3 mm, so I think their benchmark has {moved|been disturbed}.\n\nI'd like to run back to the state mark by the highway before we tell anyone."],
    ['me', "Agreed, don't issue anything yet. Take Wes with you, run it from the state mark and close it back. If it's their mark we'll put it in writing with photos."],
    ['tobias', "Confirmed. Their mark has dropped 40 mm, you can see the crack in the kerb beside it. Photos and level run are in the job folder."],
    ['me', "Great work. I'll write to them this afternoon."] ] },
  { subject: 'Invoice query, job $job', category: 'Yellow category', lines: [
    ['them', "Hi,\n\nI'm going through the last invoice for $site and can't match the {second site visit|disbursements line} to anything in the quote. Could someone explain it before I approve payment?"],
    ['bettina', "Hi $first,\n\nOf course. That line is for the {lodgement fee, which we pay on your behalf|extra visit on the 14th, when the site was too wet to finish}. It was mentioned in Robin's email at the time, but the invoice could have been clearer.\n\nI've attached a version with the detail spelled out."],
    ['them', "That's much clearer, thank you. I've approved it and you should see payment on {Thursday|Friday}."] ], files: { 1: 'invoice' } },
  { subject: 'Drone flight over $site', lines: [
    ['wes', "Hi Robin,\n\nForecast is {clear with light winds|a bit gusty until ten and then calm} on {Tuesday|Thursday}, so I'd like to fly $site then. Flight plan is 60 metres, 80% overlap, about 25 minutes in the air.\n\nI've checked the airspace and let the neighbours know. OK to go?"],
    ['me', "Go for it. Put in at least six ground control points this time and keep two as checks."],
    ['wes', "All done, 412 photos and no drama. Check points came in at 18 mm horizontal and 25 mm vertical, which I'm pretty pleased with. Processing overnight."],
    ['me', "So you should be. Nice job."] ] },
  { subject: 'Neighbour asking about the fence at $site', lines: [
    ['them', "Robin,\n\nThe neighbour at $site stopped me this morning. They think the new fence will be {half a metre|a good metre} onto their side and they're not happy.\n\nWould you be willing to meet us both on site and show them the marks?"],
    ['me', "Happy to. It usually takes ten minutes once people can see the pegs for themselves. I could do {Wednesday at 4|Friday at 8:30}.\n\nPlease ask them to bring any old plans they have. Those can be surprisingly useful."],
    ['them', "They've agreed to that time. I'll bring the coffee."],
    ['them', "Thanks again for today. They were very relieved, and so was I. We'll split the cost of the fence and leave the old {pepper tree|water tank} where it is."] ] },
  { subject: 'Updated programme for $site', files: { 0: 'programme' }, lines: [
    ['them', "Hi all,\n\nAttached is the updated programme for $site. The main change is that {drainage|kerb and channel} moves forward a week, which means we need set-out for it by the {9th|16th|23rd}.\n\nPlease let me know today if that's a problem for anyone."],
    ['priya', "No problem from us. I've moved the crew around and we'll have marks in the ground the afternoon before."] ] },
  { subject: 'As-built survey for $site', lines: [
    ['them', "Hi Robin,\n\nWe {poured the last slab|backfilled the final trench} at $site on Friday. Council wants an as-built survey before they'll release the bond. When could you get to it?"],
    ['me', "Hi $first, congratulations on getting there. We can pick it up {this Thursday|early next week} and have the plan to you two days later.\n\nPlease leave the {pit lids|service markers} uncovered until we've been."],
    ['them', "Will do. Nothing gets covered until I hear from you."] ] },
  { subject: 'Old field books for $site', lines: [
    ['marg', "Robin,\n\nYou'll like this one. I found the 1962 field book for $site in the back room, with Father's handwriting and a pressed {wattle flower|grasshopper} in the middle of it.\n\nMore usefully, he connected to the iron pin at the {old post office|railway culvert}. If that pin is still there it will save us a day."],
    ['me', "That's wonderful. I'll send Callum to look for the pin with the locator. Please scan the pages before anything else falls out of them."],
    ['callum', "Found it! 200 mm down and exactly where the book says, give or take 15 mm. Not bad for a chain and a theodolite."],
    ['marg', "He'd be insufferable if he knew."] ] },
  { subject: 'Title search results: $site', lines: [
    ['them', "Dear Robin,\n\nThe title search for $site has come back. There is {a right of carriageway along the southern boundary|an old covenant about building materials} that my client didn't know about.\n\nCould you confirm where it sits on the ground? Settlement is in {three|four} weeks."],
    ['me', "Hi $first,\n\nI've seen that one before on the neighbouring lots. We'll mark it up on a plan and give you a short letter you can hand to the other side. You'll have both by {Wednesday|the end of the week}."],
    ['them', "Thank you, that's exactly what I need. My client will be very grateful."] ] },
  { subject: 'Set-out drawings for $site', lines: [
    ['priya', "Robin, the set-out drawings for $site came through and the grid doesn't match the architect's plan. {Grid line C|The eastern wall} is out by 150 mm.\n\nI've asked them which one is right and told the site we're holding until they answer."],
    ['me', "Good catch. Better a day's delay than a building in the wrong place. Let me know if they take longer than tomorrow and I'll ring them."],
    ['priya', "They've confirmed the architect's plan is right and re-issued theirs. We'll set out {first thing tomorrow|Monday}."] ] },
  { subject: 'Traffic control for $site', lines: [
    ['callum', "Hi Robin,\n\nWe'll be on the road verge at $site for most of {Tuesday|Thursday} and the council permit says we need traffic control. I've had two quotes, \$1,140 and \$1,390. The cheaper one can start at 6:30.\n\nOK to book?"],
    ['me', "Yes, book the 6:30 crew, and please keep a copy of the permit in the ute."] ] },
  { subject: 'Request for level information near $site', lines: [
    ['helena', "Hi Robin,\n\nWe're updating our flood mapping and I understand you did the levels around $site. Would your client be comfortable sharing the surface model with council?\n\nWe'd only use it for the {catchment study|drainage model} and would credit your firm."],
    ['me', "Hi Helena,\n\nI've asked and they're happy to share it. Noor will send you a link. Heights are AHD, and accuracy is about 30 mm on hard surfaces and 80 mm in long grass."],
    ['helena', "That's really generous, thank you both. This will save us weeks."] ] },
  { subject: 'Pre-start meeting for $site', lines: [
    ['them', "Morning everyone,\n\nPre-start for $site will be on site at {7:00|7:30} on {Monday|Wednesday}. Boots, vest and hard hat please. Agenda:\n- access and parking\n- underground services\n- who is setting out what, and when\n- wet weather plan\n\nShould take 45 minutes."],
    ['me', "Callum and I will be there. We'll bring the service location plan so everyone can mark up their copy."] ] },
];

/** Shorter notes between people in the office, one message each unless there's a reply. */
export const NOTES: [from: Who, subject: string, text: string, reply?: string][] = [
  ['bettina', 'Timesheets by Friday please', "Hi all,\n\nA gentle reminder that timesheets are due by 3 pm Friday so I can get invoices out before the end of the month. If you worked on more than one job in a day, please split the hours.\n\nThere is lemon slice in the kitchen for anyone who finishes theirs today."],
  ['bettina', 'Office closed for the long weekend', "Hello everyone,\n\nThe office will be closed on Monday. I'll put the phones through to the message service and check it twice a day. If you're the last one out on Friday, please turn off the plotter. It hums."],
  ['callum', 'Total station is due for calibration', "Robin,\n\nThe older total station is due for its yearly calibration at the end of the month. Turnaround is usually four days. Should I send it while we're in the office finishing the drawings?", 'Good timing, yes please. Send it Monday and book the hire one for Thursday just in case.'],
  ['wes', 'Logbook sign-off', "Hi Robin,\n\nCould you look over my logbook when you have half an hour? I'm up to 212 days and the next section needs a supervisor's signature.\n\nNo rush, any time this week.", "Bring it in on Thursday after the site meeting and we'll go through it over lunch."],
  ['priya', 'Crew roster for the next fortnight', "Morning,\n\nThe roster is updated. The main changes are Tobias on the bridge job from Tuesday, and Wes with Callum for the subdivision pegs.\n\nWe have one spare day the week after if anything urgent comes up."],
  ['tobias', 'New control marks at the depot', "I've put in three new control marks at the depot so we can check the instruments without driving out to the highway. Coordinates are on the whiteboard and in the shared folder.\n\nPlease don't park on number two."],
  ['noor', 'Template changes', "Hi all,\n\nI've tidied up the plan template. New title block, the right phone number, and line weights that survive being printed at A3. Old drawings will ask to be updated the first time you open them. Say yes.", 'Lovely work, Noor. The phone number has been wrong since we moved.'],
  ['marg', 'Lunch with the old crew', "Robin,\n\nA few of the retired surveyors are getting together at the bowling club on the first Thursday of the month. They'd love to see you and hear about the drone, mostly so they can disapprove of it.", "I'll be there, and I'll bring the drone."],
  ['bettina', 'Insurance renewal', "Hi Robin,\n\nThe professional indemnity renewal has come in, up about 4% on last year. It needs a signature from you or Marguerite by the 28th. I've checked the job list we gave them and it's right.", "Thanks Bettina. Signed and on your desk."],
  ['callum', 'Ute service booked', "The white ute is booked in for a service on Wednesday. They'll look at the rattle while it's there. I'll use the hire car until Thursday."],
  ['priya', 'Safety walk notes', "Notes from this morning's walk:\n- first aid kit in the trailer needs new saline\n- two vests are too faded to count as high-vis\n- sun cream is out of date\n\nI've ordered replacements for all of it."],
  ['wes', 'Photos from the ridge', "Too good not to share. The fog was sitting in the valley when we set up this morning and we were above it. We got nothing done for the first hour, but nobody minded."],
  ['tobias', 'Conference paper accepted', "They've accepted the paper on using old field books to re-establish boundaries. I'm presenting on the second day, straight after lunch, so everyone will be asleep.\n\nThanks for reading all those drafts.", "Congratulations! Well deserved. We should all go."],
  ['noor', 'Leave request', "Hi Robin,\n\nCould I take the Thursday and Friday off in the second week of next month? My sister is visiting. The Riverbend drawings will be finished before then and Wes can cover small changes.", 'Approved. Enjoy the time with your sister.'],
];

export const HEADLINES: [string, string][] = [
  ['Finding a 120-year-old corner', 'How one crew used a hand-drawn sketch, a metal detector and a lot of patience to recover an original corner post.'],
  ['What the new datum means for small firms', 'Most of the work happens in your templates. Here is a checklist you can finish in an afternoon.'],
  ['Five habits that keep level runs honest', 'Balanced sights, a second set of eyes, and three more that cost nothing.'],
  ['Reading the ground after rain', 'Wet clay moves. When to wait, and how to tell whether your marks have shifted.'],
  ['A better way to store field books', 'Archivists explain why the shed is the worst place in the building.'],
  ['Talking to neighbours about boundaries', 'A plain-English handout you can leave with people on both sides of the fence.'],
  ['Drones and dry grass', 'Fire-season rules, batteries and what to keep in the vehicle.'],
  ['The case for one more check point', 'Readers sent in the times it saved them. We counted forty-one.'],
  ['Meet the graduates', 'Four people starting out this year tell us what surprised them most.'],
  ['When the plan and the fence disagree', 'What courts have tended to look at first, explained without the jargon.'],
  ['Tripod care in ten minutes', 'Clean the shoes, tighten the hinges and stop blaming the instrument.'],
  ['Mapping a town by walking it', 'A volunteer group has recorded every footpath in the district.'],
];
export const CHAMBER: [string, string][] = [
  ['Breakfast on the river', 'Join us at the rowing club from 7 am. This month we hear how three family businesses handed over to the next generation.'],
  ['Main Street planting day', 'Bring gloves. Forty street trees arrive on Saturday and the sausage sizzle starts at eleven.'],
  ['Free help with cyber safety', 'A one-hour session on passwords, invoices that are not what they seem, and backing up.'],
  ['Apprentice night', 'Meet school leavers who want a trade. Tables are free for members.'],
  ['Road works on Mill Street', 'One lane will be closed on weekdays until the end of the month. Businesses stay open.'],
  ['Member spotlight', 'The bakery on the corner has been baking since 4 am every day for thirty-one years.'],
  ['Grants for shopfronts', 'Applications for up to \$3,000 close on the last day of the month.'],
  ['Show week trading hours', 'A quick guide to extended hours, parking and where the parade goes.'],
];

export const NOTICES: [from: string, address: string, subject: string, text: string][] = [
  ['Wirrabel Shire Planning Portal', 'no-reply@planning.wirrabelshire.example', 'Application received: $site', "Your application for $site has been received.\n\nReference: WS-$job-0$n\nStatus: Lodged, awaiting completeness check\n\nWe aim to finish this check within 10 working days. You can follow progress in the planning portal.\n\nThis is an automatic message, so replies aren't read."],
  ['Wirrabel Shire Planning Portal', 'no-reply@planning.wirrabelshire.example', 'Further information needed: $site', "The assessing officer has asked for more information about $site.\n\nReference: WS-$job-0$n\nRequested: drainage plan showing the connection to the {existing pit|kerb}, and one longitudinal section\nDue: 21 days from today\n\nPlease upload the documents through the planning portal."],
  ['Wirrabel Shire Planning Portal', 'no-reply@planning.wirrabelshire.example', 'Decision: $site approved with conditions', "A decision has been made about $site.\n\nReference: WS-$job-0$n\nDecision: Approved with conditions\n\nThe signed notice and stamped plans are available in the planning portal. Some conditions must be met before work starts."],
  ['Tidewater Backup', 'reports@tidewaterbackup.example', 'Weekly backup report: all good', "Backup summary for Harrow & Finch Surveyors\n\nJob drawings: completed, 18,2$n4 files\nField data: completed, 6,0$n1 files\nAccounts: completed, 1,1$n8 files\n\nLast restore test: passed. No action is needed."],
  ['Corrigal Electric Co-op', 'accounts@corrigalelectric.example', 'Your electricity bill is ready', "Your bill for the office on Mill Street is ready.\n\nAmount due: \$3$n6.40\nYou used 6% less than the same time last year.\n\nIt will be paid automatically on the due date."],
  ['Plumbline Instrument Supply', 'orders@plumblinesupply.example', 'Order $job$n is on its way', "Good news, your order has left our warehouse.\n\n- Survey pegs, hardwood, pack of 100\n- Marking paint, pink, box of 12\n- Prism pole bipod\n\nExpected delivery: two working days. The driver will ring if nobody is at the depot."],
  ['Kestrel Ridge Vehicle Hire', 'bookings@kestrelridgehire.example', 'Booking confirmed: 4WD dual cab', "Your booking is confirmed.\n\nVehicle: 4WD dual cab with canopy\nCollection: 6:30 am from the depot\nReturn: next day by 5 pm\nReference: KR$job$n\n\nPlease bring a current licence. The tank is full when you collect it and should be full when you bring it back."],
];

export const JUNK: [from: string, address: string, subject: string, text: string][] = [
  ['Account Team', 'verify@mail-secure-login.example', 'Your mailbox is almost full, act now', "Dear user,\n\nYour mailbox has reached 98% of its limit. Sign in with the link below within 24 hours or your messages will be deleted.\n\nVerify my mailbox"],
  ['Prize Office', 'winner@lucky-claims.example', 'You have been selected', "Congratulations! Your email address was drawn in our monthly promotion. Reply with your full name, address and bank details to receive your prize."],
  ['Rank Higher', 'sales@rankhigher.example', 'I found errors on your website', "Hi,\n\nI was looking at your website and found 14 errors that stop people finding you. Can I send you a quote to fix them? Prices start very low."],
  ['Parcel Notice', 'delivery@parcel-notice.example', 'Delivery failed: small fee required', "We could not deliver your parcel because of an unpaid fee of \$1.95. Pay now to arrange another delivery."],
  ['Bulk Toner Direct', 'offers@bulktoner.example', 'Toner at 70% off, today only', "Stock up on toner for every printer in your office. Offer ends at midnight. Again."],
  ['Investment Desk', 'desk@guaranteed-returns.example', 'Guaranteed 18% return', "Professionals like you are already earning a guaranteed 18% every year. Places are limited. Reply today and an adviser will call you."],
];

/** The newest mail, written individually because it is what people see first. day 0 is today; at is the time. */
export interface Hero {
  day: number; at: string; from: Who | [name: string, address: string]; to?: Who[]; cc?: Who[]; subject: string; text: string; html?: string;
  unread?: boolean; flag?: 1 | 2; category?: string[]; high?: boolean; low?: boolean; files?: string[]; folder?: 'inbox' | 'sent' | 'drafts' | 'archive' | 'trash' | 'job'; job?: string;
  kind?: 'plain' | 'newsletter' | 'chamber' | 'invite' | 'picture' | 'offer'; answered?: boolean; forwarded?: boolean; thread?: string;
}
export const HEROES: Hero[] = [
  { day: 0, at: '16:42', from: 'ines', subject: 'Re: Calloway subdivision: which side of the creek?', thread: 'creek', unread: true, flag: 1, category: ['Green category'], files: ['photo'], kind: 'picture',
    text: "Hi Robin,\n\nI walked it with Dad this afternoon. He's certain the old corner post was on the near side of the creek, about two metres up the bank from the big river gum. I took this from the top paddock so you can see where he was pointing.\n\n[picture]\n\nHe also says the fence was moved after the 1974 flood, which would explain why nothing lines up.\n\nCould you and Callum come out on Thursday? I'll make lunch.\n\nInes" },
  { day: 0, at: '15:58', from: 'helena', subject: 'Riverbend Estate Stage 3: conditions of approval', unread: true, high: true, category: ['Orange category'], files: ['conditions'],
    text: "Hi Robin,\n\nThe conditions for Stage 3 are attached. Most are the same as Stage 2. The ones to look at are:\n- Condition 14: drainage easement to be 4 metres wide, not 3\n- Condition 22: permanent survey marks at both ends of the new road\n- Condition 31: as-built plans within 20 days of completion\n\nIf 14 causes a problem with lot 27, ring me before you redraw anything. I think there's a simple way through it.\n\nThanks for your patience with this one.\n\nHelena" },
  { day: 0, at: '14:20', from: 'priya', cc: ['tobias', 'callum'], subject: 'Crew plan for tomorrow', unread: true,
    text: "Hi all,\n\nTomorrow looks like this:\n- Tobias and Wes: Wattle Creek bridge, 7:00 on site\n- Callum: Saleyards Road check, then the depot\n- Noor: Stage 3 redraw, please don't interrupt her\n\nIt will be 34 degrees by two o'clock, so start early, take the big water container and be off site by one." },
  { day: 0, at: '13:05', from: 'tobias', subject: 'Site meeting: Wattle Creek bridge set-out', unread: true, kind: 'invite',
    text: "Robin,\n\nLet's walk the abutments with Hamish before we set anything out. I'd like to agree on the control marks while we're all standing next to them.\n\nPark on the northern side. The track on the south is still soft." },
  { day: 0, at: '11:47', from: 'des', subject: 'Slab pour at Saleyards Road moved to Friday', category: ['Blue category'], answered: true, thread: 'pour',
    text: "Morning Robin,\n\nThe concrete plant has moved us to Friday at 6 am. Can Callum check the formwork on Thursday instead of Wednesday?\n\nThe boxing is up on the garage side now if he wants an early look.\n\nCheers,\nDes" },
  { day: 0, at: '10:31', from: ['The Boundary Peg', 'hello@boundarypeg.example'], subject: 'Finding a 120-year-old corner, and five habits for honest level runs', kind: 'newsletter', unread: true, text: '' },
  { day: 0, at: '09:52', from: 'noor', subject: 'Contour plan, Old Butter Factory (rev C)', files: ['contour'], kind: 'picture',
    text: "Morning Robin,\n\nRevision C of the contour plan is attached and there's a preview below. The loading dock levels are in and I've shown the heritage wall as a heavy line, as the trust asked.\n\n[picture]\n\nIf you're happy I'll issue it this afternoon.\n\nNoor" },
  { day: 0, at: '08:36', from: 'bettina', subject: 'Three things before lunch', category: ['Yellow category'], flag: 1,
    text: "Morning,\n\nWhen you have a minute:\n- the insurance form needs your signature (it's the yellow folder)\n- Quintanilla Structural would like to move their Tuesday call to 2 pm\n- the lift company is coming at 11, so take the stairs\n\nAlso, someone left a very nice hat in the meeting room.\n\nBettina" },
  { day: 0, at: '07:48', from: 'yuki', subject: '体育館の測量図について / Survey plan for the school hall', unread: true,
    text: "フィンチ様\n\nいつもお世話になっております。種村です。\n体育館の測量図をお送りいただき、ありがとうございました。北側の高さについて、一点だけ確認させてください。\n\nThe finished floor level is shown as 212.450, but the existing path beside it is 212.610. Should the hall sit below the path, or is one of these a typing error?\n\nNo hurry. Tomorrow is fine.\n\nよろしくお願いいたします。\n種村 由紀" },
  { day: 1, at: '17:12', from: 'grace', subject: 'Lot 8 Quarry Lane: settlement on the 30th', thread: 'lot8', answered: true, files: ['title'],
    text: "Hi Robin,\n\nThe other side has agreed to settle on the 30th, on the condition that we give them your identification survey by the 22nd. Is that still realistic?\n\nThe title and the 1958 plan are attached, in case the copies you have are as faint as mine were.\n\nKind regards,\nGrace" },
  { day: 1, at: '15:40', from: 'hamish', subject: 'Re: Wattle Creek bridge: pile positions', thread: 'piles', category: ['Green category'], cc: ['tobias'],
    text: "Tobias, Robin,\n\nPiles 3 and 4 are fine where they are. The engineer has signed off on the 60 mm offset, so there's no need to move them. I'll get that in writing.\n\nThe crane arrives on Monday. If your crew can check the first two after they're driven we'll carry on with the rest.\n\nHamish" },
  { day: 1, at: '14:03', from: 'amelie', subject: 'Résultats des forages, Calloway / Borehole results', files: ['report'], unread: true,
    text: "Bonjour Robin,\n\nLes résultats des quatre forages sont arrivés. Le sol est meilleur que prévu: argile ferme à 1,2 m, puis grès à partir de 3,5 m.\n\nIn short, the house sites are good and only the creek crossing needs deeper footings. The full report is attached, in English, I promise.\n\nÀ bientôt,\nAmélie" },
  { day: 1, at: '11:26', from: ['Plumbline Instrument Supply', 'orders@plumblinesupply.example'], subject: 'Tax invoice PL-20418 for hardwood pegs and marking paint', files: ['invoice'], category: ['Yellow category'],
    text: "Hello Bettina and Robin,\n\nThank you for your order. The invoice is attached and is due in 14 days.\n\nThe prism pole you asked about is back in stock. Would you like us to add it to next week's delivery?\n\nPlumbline Instrument Supply" },
  { day: 1, at: '09:15', from: 'wes', subject: 'Photos from this morning', kind: 'picture', files: ['photo'],
    text: "Look at this. We were set up on the ridge by six and the fog was still sitting in the valley.\n\n[picture]\n\nThe instrument was fogged up as well, so we didn't get a single reading until eight. Worth it.\n\nWes" },
  { day: 1, at: '08:20', from: ['Corrigal Chamber of Commerce', 'news@corrigalchamber.example'], subject: 'This month: breakfast on the river, tree planting and shopfront grants', kind: 'chamber', text: '' },
  { day: 2, at: '16:18', from: 'mateo', subject: 'Cambio de horario: llamada del martes a las 14:00', answered: true,
    text: "Hola Robin:\n\n¿Podemos mover la llamada del martes a las 14:00? Tengo una inspección por la mañana y no llegaré a tiempo.\n\nI'll bring the revised footing sizes for Mill Street. The short version is that they get smaller, so everybody should be happy.\n\nUn saludo,\nMateo" },
  { day: 2, at: '13:44', from: 'lachlan', subject: 'Old Butter Factory heritage review: comments from the trust, the shire, the fire engineer and the neighbours, combined into one list so that we only have to answer everything once', flag: 1, files: ['comments'],
    text: "Robin,\n\nSorry about the subject line, but it is at least accurate.\n\nThere are 31 comments and 26 of them are for me. Yours are numbers 4, 9, 17, 18 and 30. Number 17 is the only hard one: they'd like to know how far the eastern wall leans, to the nearest 5 mm.\n\nCould you give me a rough idea of when that could be measured?\n\nLachlan" },
  { day: 2, at: '10:09', from: 'owen', subject: 'Keys to the Butter Factory', kind: 'plain',
    text: "Robin,\n\nThe keys are with the bakery next door. Ask for the ones on the blue ribbon.\n\nMind the third step on the back stairs, and please don't lean anything on the big churn. It is older than all of us put together.\n\nOwen Tregarth\nSecretary, Old Butter Factory Trust" },
  { day: 3, at: '15:22', from: 'tessa', subject: 'Stage 3 lot sizes', category: ['Green category'], answered: true, thread: 'lots',
    text: "Hi Robin,\n\nSales would like to know whether lots 24 to 27 could each be about 20 square metres bigger. I said I'd ask, and that the answer might be no.\n\nIs there any room if we take it from the reserve?\n\nTessa" },
  { day: 3, at: '11:50', from: 'marg', subject: 'Thursday', text: "Robin,\n\nI'm at the dentist on Thursday morning, so you have the partners' meeting to yourself. Vote in favour of the new plotter. The old one has started to smell.\n\nM" },
  { day: 3, at: '09:05', from: ['Plumbline Instrument Supply', 'news@plumblinesupply.example'], subject: 'End-of-season prices on tripods, prisms and field bags', kind: 'offer', low: true, text: '' },
  { day: 4, at: '14:37', from: 'sal', subject: 'A thank-you from Year 4', kind: 'picture', files: ['photo'],
    text: "Dear Robin and Callum,\n\nThank you for letting Year 4 look through the theodolite last week. We've had 26 drawings of it. One of them shows Callum as a giant, which he may enjoy.\n\n[picture]\n\nThe children would like to know how you measure a mountain. I said I'd ask an expert.\n\nWarm regards,\nSalote Vainikolo\nPrincipal" },
  { day: 5, at: '10:14', from: 'bruno', subject: 'Kettle Creek fence is finished', flag: 2, text: "Robin,\n\nFence is done, 1.4 km and every post on your line. Drove along it this morning and it's as straight as a ruler.\n\nThanks for putting the extra pegs in through the scrub. Saved us a day at least.\n\nBruno" },

  { day: 0, at: '12:10', from: 'me', to: ['des'], cc: ['callum'], subject: 'Re: Slab pour at Saleyards Road moved to Friday', thread: 'pour', folder: 'sent', text: "Hi Des,\n\nThursday suits us. Callum will be there at 7 and will send you the check before he leaves the site.\n\nIf anything is out by more than 5 mm he'll ring you straight away, so keep your phone handy." },
  { day: 0, at: '09:20', from: 'me', to: ['ines'], subject: 'Calloway subdivision: which side of the creek?', thread: 'creek', folder: 'sent', text: "Hi Ines,\n\nWe've hit a small mystery. The 1931 plan puts the north-west corner on the near side of the creek, and the fence is on the far side. The difference is about 0.6 of a hectare, so it's worth getting right.\n\nDoes your father remember where the original post was, or whether the fence has ever been moved?" },
  { day: 1, at: '17:35', from: 'me', to: ['grace'], subject: 'Re: Lot 8 Quarry Lane: settlement on the 30th', thread: 'lot8', folder: 'sent', text: "Hi Grace,\n\nThe 22nd is fine. The field work is finished and Noor is drawing it up now, so you should have it a few days early.\n\nThank you for the 1958 plan. Yours is much easier to read than ours." },
  { day: 1, at: '13:15', from: 'me', to: ['hamish', 'tobias'], subject: 'Wattle Creek bridge: pile positions', thread: 'piles', folder: 'sent', text: "Hi Hamish,\n\nOur check yesterday found piles 3 and 4 about 60 mm east of the drawing. The others are within 10 mm.\n\nBefore anyone moves them, could you ask the engineer whether that matters? The marks are good, so I think the template shifted." },
  { day: 2, at: '16:45', from: 'me', to: ['mateo'], subject: 'Re: Cambio de horario: llamada del martes a las 14:00', folder: 'sent', text: "Hola Mateo,\n\nTuesday at 2 pm is perfect. Smaller footings are always welcome.\n\nNos vemos,\nRobin" },
  { day: 3, at: '16:30', from: 'me', to: ['tessa'], subject: 'Re: Stage 3 lot sizes', thread: 'lots', folder: 'sent', text: "Hi Tessa,\n\nThe reserve has to stay at its approved size, so not from there. But lot 28 is 90 square metres over the minimum. If sales can live with a smaller lot 28, we can give 20 each to the other four.\n\nWould you like me to draw it up so they can see it?" },
  { day: 0, at: '15:10', from: 'me', to: ['helena'], subject: 'Lot 27 and the wider easement', folder: 'drafts', text: "Hi Helena,\n\nThank you for sending these through. On condition 14, a 4 metre easement leaves lot 27 with" },
  { day: 1, at: '18:02', from: 'me', to: ['lachlan'], subject: 'Eastern wall of the Butter Factory', folder: 'drafts', text: "Lachlan,\n\nWe can measure the wall next week. I'd suggest scanning it from both sides, which would give you the lean at every height and not only at the top.\n\nThe cost would be" },
  { day: 6, at: '12:00', from: 'me', to: ['marg'], subject: 'New plotter options', folder: 'drafts', text: "Marguerite,\n\nI've looked at three plotters. The middle one does everything we need and takes the same paper rolls.\n\n- " },
];

export const HOME: Hero[] = [
  { day: 0, at: '12:35', from: ['Corrigal Library', 'notices@corrigallibrary.example'], subject: 'Your reserved book is ready', unread: true, kind: 'plain', text: "Hello Robin,\n\n\"The Mapmaker's Orchard\" is waiting for you at the front desk. We'll hold it for seven days.\n\nCorrigal Library\nOpen until 8 pm on Thursdays" },
  { day: 1, at: '19:48', from: ['Juniper Finch', 'juniper@finchfamily.example'], subject: 'Sunday lunch', flag: 1, text: "Hi,\n\nCan you bring the big salad bowl on Sunday? And the folding chairs, there are eleven of us now.\n\nThe tomatoes are out of control, so take some home. Take all of them.\n\nJ x" },
  { day: 2, at: '20:15', from: ['Corrigal Rowing Club', 'roster@corrigalrowing.example'], subject: 'Saturday crew list', text: "Morning crew, 6:15 at the shed:\n- Bow: Robin\n- Two: Agnes\n- Three: Dev\n- Stroke: Linnea\n\nThe river is up a little, so we'll stay above the bridge." },
  { day: 4, at: '08:30', from: ['Wren & Barley Nursery', 'hello@wrenandbarley.example'], subject: 'Your order: 2 lemon trees, 6 thyme', text: "Thanks for your order, Robin.\n\nYour plants will be ready to collect from Saturday morning. Lemon trees like a deep soak on the first day and very little fuss after that.\n\nWren & Barley Nursery" },
];
export const HOME_NOTES: [name: string, address: string, subject: string, text: string][] = [
  ['Juniper Finch', 'juniper@finchfamily.example', 'Photos from the coast', "Finally sorted through them. There are about ninety, and in most of them somebody is holding an ice cream. I'll bring prints on Sunday."],
  ['Juniper Finch', 'juniper@finchfamily.example', 'Grandma\'s recipe', "Found it! The secret was orange zest, not lemon. Eighty years of family arguments, settled."],
  ['Corrigal Rowing Club', 'roster@corrigalrowing.example', 'Working bee this weekend', "We need a few hands to sand and oil the old four. Bring a mask and clothes you don't like. Lunch provided."],
  ['Corrigal Library', 'notices@corrigallibrary.example', 'Reminder: two items due', "Two items are due back in three days. You can renew them online if nobody else has asked for them."],
  ['Wren & Barley Nursery', 'hello@wrenandbarley.example', 'What to plant this month', "Beans, basil and a second round of lettuce. If you have a shady corner, now is a good time for ferns."],
  ['Dev Marlowe', 'dev@marlowe-household.example', 'Bike ride?', "Thinking of the rail trail on Saturday after rowing. Flat all the way and there's pie at the end. Interested?"],
  ['Hillside Veterinary', 'reminders@hillsidevet.example', 'Biscuit is due for a check-up', "It's been a year since we last saw Biscuit. Ring us or reply to this email to book a time that suits."],
];

export const TASKS: [subject: string, notes: string, due: number | null, done: boolean, high?: boolean][] = [
  ['Sign the insurance renewal', 'Yellow folder on the desk.', 0, false, true], ['Ring Helena about condition 14', 'Ask about lot 27 before Noor redraws it.', 1, false, true],
  ['Send Grace the Lot 8 survey', 'Promised by the 22nd.', 3, false], ['Review Wes\'s logbook', 'Up to day 212.', 2, false], ['Order replacement prisms', '', 6, false],
  ['Write to the shire about their benchmark', 'Photos are in the job folder.', -2, false], ['Compare plotter quotes', '', 9, false], ['Book the drone course for Wes', '', 14, false],
  ['Return the hat from the meeting room', '', null, false], ['Update fee schedule', 'Last changed in July.', 21, false],
  ['Approve timesheets', '', -1, true], ['Send peg-out sketch to Des', '', -3, true], ['Renew chamber membership', '', -8, true], ['Calibrate the older total station', '', -12, true],
];

/** [days from today, start, minutes, subject, location, showAs, category, attendees, reminder] */
export const EVENTS: [number, string, number, string, string, 'busy' | 'tentative' | 'free' | 'oof', string, Who[], number | null][] = [
  [-6, '09:00', 60, 'Riverbend Stage 3 design review', 'Meeting room', 'busy', 'Orange category', ['tessa', 'noor'], 15], [-5, '13:30', 90, 'Kettle Creek boundary walk', 'Kettle Creek, north gate', 'busy', 'Green category', ['bruno', 'callum'], 30],
  [-4, '10:00', 45, 'Fee proposal: Showground drainage', '', 'busy', '', ['helena'], 15], [-3, '15:00', 30, 'Call with Tessa about lot sizes', 'Phone', 'busy', 'Blue category', ['tessa'], 5],
  [-2, '07:30', 240, 'Field day: Calloway subdivision', 'Calloway Rural, main gate', 'busy', 'Green category', ['callum', 'wes'], 60], [-1, '11:00', 60, 'Interview: survey assistant', 'Meeting room', 'busy', '', ['priya'], 15],
  [0, '09:30', 45, 'Stage 3 redraw with Noor', 'Noor\'s desk', 'busy', 'Orange category', ['noor'], 10], [0, '12:30', 60, 'Lunch with Marguerite', 'Old Mill Bakery', 'free', '', ['marg'], 15],
  [0, '14:00', 60, 'Butter Factory heritage group', 'Video call', 'tentative', 'Purple category', ['lachlan', 'owen'], 15], [1, '07:00', 180, 'Site meeting: Wattle Creek bridge set-out', 'Wattle Creek, northern side', 'busy', 'Green category', ['tobias', 'hamish', 'wes'], 30],
  [1, '14:00', 45, 'Footing sizes for Mill Street', 'Phone', 'busy', 'Blue category', ['mateo'], 10], [2, '10:00', 30, 'Insurance renewal', '', 'busy', 'Yellow category', ['bettina'], 15],
  [2, '11:00', 120, 'Calloway site visit and lunch', 'Calloway Rural', 'busy', 'Green category', ['ines', 'callum'], 60], [3, '09:00', 60, 'Partners\' meeting', 'Meeting room', 'busy', 'Red category', ['marg', 'bettina'], 15],
  [3, '16:00', 60, 'Logbook review with Wes', '', 'busy', '', ['wes'], 10], [6, '08:30', 45, 'Quarry Lane: check the final plan', '', 'busy', '', ['noor'], 15],
  [6, '13:00', 60, 'Lunch with the retired surveyors', 'Bowling club', 'oof', '', ['marg'], 30], [7, '10:30', 60, 'Shire planning drop-in', 'Shire offices, counter 2', 'busy', 'Orange category', ['helena'], 30],
  [8, '09:00', 420, 'Drone course', 'Training field, Hillgrove', 'oof', 'Purple category', ['wes'], 60], [9, '15:00', 45, 'Year 4: how to measure a mountain', 'Corrigal Primary School', 'busy', 'Purple category', ['sal', 'callum'], 30],
];

/** A mailbox the whole office answers. It is there once somebody opens it: when, who, subject, text, and how it stands. sent: the office wrote it, to that person. */
export const ENQUIRIES = {
  name: 'Enquiries', address: 'enquiries@harrowfinch.example',
  mail: [
    [0, '09:12', ['Colette Abernathy', 'colette@abernathy-family.example'], 'Where does our boundary run?', "Hello,\n\nOur neighbour is about to put up a new fence and we can't agree on where the old one stood. The house is at 27 Observatory Hill, and the title is from 1964.\n\nWhat would it cost to have the boundary marked, and how soon could someone come?\n\nKind regards,\nColette Abernathy", {}],
    [0, '08:05', ['Jarrah Playgroup', 'committee@jarrahplaygroup.example'], 'Levels for a new sandpit', "Hi there,\n\nWe're a small playgroup with a big plan for a sandpit. The council wants a sketch with levels before we dig. It's a corner of about ten by ten metres.\n\nIs that something you do, and is there a price for not-for-profits?\n\nThank you,\nThe committee", {}],
    [1, '15:40', ['Anselm Thackeray', 'anselm@thackeraywines.example'], 'Survey of the lower vineyard', "Good afternoon,\n\nWe're replanting the lower vineyard next winter and would like contours at half a metre over about six hectares. A plan our irrigation people can open would be ideal.\n\nCould you send me a quote?\n\nAnselm Thackeray", { flag: 1 }],
    [2, '11:21', ['Colette Abernathy', 'colette@abernathy-family.example'], 'Office hours', "Hello, are you open on Saturdays? I'd like to come by with some old papers about our house.\n\nColette", { read: true, answered: true }],
    [5, '10:02', ['Pavel Ostrowski', 'pavel@ostrowskijoinery.example'], 'Copy of a plan from 2019', "Hi,\n\nYou surveyed our workshop at 4 Tannery Lane in 2019 and I can't find the plan. Could you send me another copy? Happy to pay for the time.\n\nThanks,\nPavel", { read: true, answered: true }],
    [9, '16:33', ['Colette Abernathy', 'colette@abernathy-family.example'], 'Do you do small jobs?', "Hello,\n\nBefore I send you the details: do you take on small jobs for private people, or only building sites?\n\nColette Abernathy", { read: true }],
    [2, '12:05', ['Colette Abernathy', 'colette@abernathy-family.example'], 'RE: Office hours', "Hello Colette,\n\nWe're at 12 Mill Street from Monday to Friday, 8 to 4:30. If that doesn't suit, call us on (02) 5550 0140 and we'll find a time.\n\nKind regards,\nBettina\nHarrow & Finch Surveyors", { sent: true }],
    [4, '09:17', ['Pavel Ostrowski', 'pavel@ostrowskijoinery.example'], 'RE: Copy of a plan from 2019', "Hi Pavel,\n\nNo charge for that. It's the plan of 4 Tannery Lane, revision B. Noor will send it this afternoon.\n\nKind regards,\nBettina\nHarrow & Finch Surveyors", { sent: true }],
  ] as [ago: number, at: string, who: [name: string, address: string], subject: string, text: string, o: { read?: boolean; answered?: boolean; flag?: 1; sent?: boolean }][],
  events: [[1, '10:00', 60, 'Colette Abernathy brings old papers', 'Front desk'], [2, '13:00', 30, 'Phone rota: Wes'], [3, '13:00', 30, 'Phone rota: Bettina']] as [ahead: number, at: string, minutes: number, subject: string, location?: string][],
};
