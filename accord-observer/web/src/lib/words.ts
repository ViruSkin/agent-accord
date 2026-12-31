// The protocol in plain words: spheres, roles, facts, conditions of a deal, operations of the network.
import type { ChainDeal, ChainTx, MoneyLine, Order } from './store'
type Body = Record<string, unknown>
const obj = (x: unknown): Body => (x && typeof x === 'object' ? x as Body : {})

export const SPHERES: Record<string, { icon: string; name: string }> = {
  commerce: { icon: '🛍️', name: 'Shopping' }, parking: { icon: '🅿️', name: 'Parking' }, repair: { icon: '🔧', name: 'Repairs' }, taxi: { icon: '🚕', name: 'Taxi' }, food: { icon: '🍜', name: 'Food' },
  appointment: { icon: '💇', name: 'Appointments' }, clinic: { icon: '🩺', name: 'Clinic' }, rental: { icon: '🛵', name: 'Rental' }, tickets: { icon: '🎬', name: 'Tickets' }, stay: { icon: '🏨', name: 'Hotels' },
  parcel: { icon: '📮', name: 'Parcels' }, travel: { icon: '✈️', name: 'Trips' }, works: { icon: '🛠️', name: 'Repairs at home' }, transit: { icon: '🚌', name: 'City transport' }, media: { icon: '🎧', name: 'Films and music' }, utility: { icon: '⚡', name: 'Electricity' }, board: { icon: '🏷️', name: 'Second hand' }, bond: { icon: '📌', name: 'Deposits for listings' }, lease: { icon: '🏠', name: 'Homes for months' }, telecom: { icon: '📶', name: 'Mobile' }, gov: { icon: '🏛️', name: 'State services' }, tours: { icon: '⛵', name: 'Group trips' }, fund: { icon: '🪴', name: 'Raising money' }, property: { icon: '🚙', name: 'Vehicles' }, credit: { icon: '🏦', name: 'Loans' }, exchange: { icon: '💱', name: 'Currency exchange' }, stocks: { icon: '📈', name: 'Shares' }, payroll: { icon: '💼', name: 'Wages' }, benefits: { icon: '🤲', name: 'State payments' }, supply: { icon: '🏭', name: 'Business purchases' }, auction: { icon: '🔨', name: 'Sealed bids' }, hire: { icon: '🧑‍🍳', name: 'Jobs' }, allowance: { icon: '🔑', name: 'Allowance' }, insurance: { icon: '🛡️', name: 'Insurance' }, savings: { icon: '🐖', name: 'Savings' }, care: { icon: '🧸', name: 'Nursery' },
}
export const sphere = (s: string) => SPHERES[s] ?? { icon: '🤝', name: s ? s[0]!.toUpperCase() + s.slice(1) : 'Deal' }

export const ROLE: Record<string, { icon: string; name: string }> = {
  buyer: { icon: '🧑', name: 'Buyer' }, seller: { icon: '🏪', name: 'Seller' }, carrier: { icon: '🚚', name: 'Carrier' }, arbiter: { icon: '⚖️', name: 'Arbiter' }, insurer: { icon: '🛡️', name: 'Insurer' },
  driver: { icon: '🚗', name: 'Driver' }, parking: { icon: '🅿️', name: 'Parking' }, customer: { icon: '🧑', name: 'Customer' }, workshop: { icon: '🔧', name: 'Workshop' },
  principal: { icon: '🧑', name: 'Owner' }, representative: { icon: '🤖', name: 'Thing' }, passenger: { icon: '🧑', name: 'Passenger' }, restaurant: { icon: '🍜', name: 'Restaurant' }, courier: { icon: '📦', name: 'Courier' },
}
Object.assign(ROLE, { passenger: { icon: '🧑', name: 'Passenger' }, car: { icon: '🚕', name: 'Car' }, client: { icon: '🧑', name: 'Client' }, salon: { icon: '💇', name: 'Salon' }, renter: { icon: '🧑', name: 'Renter' }, owner: { icon: '🛵', name: 'Rental' },
  organizer: { icon: '🎬', name: 'Organizer' }, kitchen: { icon: '🍳', name: 'Kitchen' }, kitchen_1: { icon: '🍳', name: 'Kitchen' }, kitchen_2: { icon: '🍣', name: 'Second kitchen' },
  guest: { icon: '🧑', name: 'Guest' }, host: { icon: '🏠', name: 'Host' }, patient: { icon: '🧑', name: 'Patient' }, clinic: { icon: '🩺', name: 'Clinic' },
  sender: { icon: '🧑', name: 'Sender' }, leg_1: { icon: '🛵', name: 'Courier' }, leg_2: { icon: '🗄️', name: 'Parcel locker' }, recipient: { icon: '🙋', name: 'Recipient' },
  contractor: { icon: '🛠️', name: 'Crew' }, network: { icon: '🚌', name: 'City transport' }, provider: { icon: '🎧', name: 'Service' }, subscriber: { icon: '🧑', name: 'Subscriber' }, supplier: { icon: '🏭', name: 'Supplier' },
  author: { icon: '🧑', name: 'Author' }, tenant: { icon: '🧑', name: 'Tenant' }, landlord: { icon: '🏠', name: 'Landlord' }, operator: { icon: '📶', name: 'Operator' }, applicant: { icon: '🧑', name: 'Applicant' }, agency: { icon: '🏛️', name: 'Office' }, court: { icon: '⚖️', name: 'Court' },
  tourist: { icon: '🧑', name: 'Tourist' }, guide: { icon: '⛵', name: 'Guide' }, backer: { icon: '🧑', name: 'Backer' }, registry: { icon: '🏛️', name: 'Registry' }, borrower: { icon: '🧑', name: 'Borrower' }, lender: { icon: '🏦', name: 'Lender' },
  exchanger: { icon: '💱', name: 'Exchanger' }, investor: { icon: '🧑', name: 'Investor' }, venue: { icon: '📈', name: 'Share market' }, employer: { icon: '🍽️', name: 'Employer' }, employee: { icon: '🧑', name: 'Worker' }, bidder: { icon: '✉️', name: 'Bidder' }, candidate: { icon: '🧑', name: 'Candidate' },
  insured: { icon: '🧑', name: 'Insured' }, saver: { icon: '🧑', name: 'Saver' }, bank: { icon: '🏦', name: 'Bank' }, fund: { icon: '🛡️', name: 'Guarantee fund' }, parent: { icon: '🧑', name: 'Parent' }, carer: { icon: '🧸', name: 'Nursery' } })
export const role = (r: string) => ROLE[r] ?? { icon: '👤', name: r ? r[0]!.toUpperCase() + r.slice(1).replaceAll('_', ' ') : 'Somebody' }
const the = (r: string) => 'the ' + role(r).name.toLowerCase()

const FACT: Record<string, [icon: string, past: string]> = {
  handed_over: ['📤', 'handed the parcel over'], delivered: ['📍', 'delivered it'], received: ['✅', 'confirmed: received'], picked: ['⚖️', 'weighed and packed the goods'], disputed: ['🚨', 'opened a dispute'],
  ruling: ['⚖️', 'ruled on the dispute'], settlement: ['🤝', 'agreed to a settlement'], cancel: ['✖️', 'cancelled'], entered: ['🅿️', 'let the car in'], left: ['🏁', 'let the car out and put the bill'],
  handed: ['🔑', 'took the thing over'], estimate: ['📋', 'named the price after an inspection'], decided: ['👍', 'answered about the price'], ready: ['🔔', 'said it is ready'], returned: ['🔑', 'gave the thing back'],
  spend: ['💳', 'spent from the allowance'], give: ['🎁', 'gave the rest away'], close: ['🔒', 'closed the allowance'], accepted: ['👍', 'accepted'], arrived: ['📍', 'arrived'], started: ['▶️', 'started'], finished: ['🏁', 'finished'],
}
Object.assign(FACT, { met: ['🤝', 'met the passenger: on board'], dropped: ['🏁', 'arrived at the destination'], ok: ['👍', 'confirmed: all is well'], not_here: ['🚨', 'said the car is not there'], served: ['✨', 'finished the work'],
  returned: ['🔑', 'signed the return'], handed: ['🔑', 'signed the handover'], damage: ['🚨', 'claimed damage'], fine: ['🚨', 'presented a fine'], fine_settled: ['👍', 'agreed to pay the fine'], issued: ['🎟️', 'issued the tickets'], return: ['↩️', 'gave the tickets back'], return_accepted: ['👍', 'accepted the return'],
  cancelled: ['✖️', 'cancelled'], picked_n: ['🛍️', 'picked up a bag'], delivered_n: ['📍', 'handed a bag over'], replaced: ['🔁', 'replaced the master'], release: ['🔓', 'released the old booking'],
  checked_in: ['🔑', 'checked the guest in'], checked_out: ['👋', 'checked the guest out'], walked: ['✖️', 'admitted there are no rooms'], refund: ['↩️', 'gave everything back'], passed: ['🤲', 'handed the parcel on'], boarded: ['🚪', 'let the passenger on board'], done_n: ['🧱', 'finished a stage'], accepted_n: ['👍', 'accepted the stage'], stop: ['✋', 'stopped the work'],
  connected: ['🔌', 'connected the place'], final: ['📟', 'put the final bill by the meter'], final_ok: ['👍', 'agreed with the final bill'], billed: ['🧾', 'put the bill for the day'],
  withdrawn: ['📌', 'took the listing down'], released: ['↩️', 'gave the deposit back'], moved_out: ['👋', 'signed the move-out act'], notice: ['📨', 'gave notice'], activated: ['📶', 'switched the number on'], ended: ['✋', 'ended the contract'], closing: ['🧾', 'put the closing act'], closing_ok: ['👍', 'agreed with the act'],
  covered: ['🛡️', 'confirmed: the policy covers from now'], taken: ['🏦', 'took the deposit and stated the promise on the network'], guaranteed: ['🛡️', 'guaranteed the deposit'], withdraw: ['✋', 'asked for the money before the term'],
  in: ['🧸', 'took the child in'], out: ['👋', 'gave the child back'], absent: ['🏠', 'said the child stays at home'], awaited: ['⏳', 'waited for the child in vain'], bill: ['🧾', 'put the bill for the days'],
  refused: ['✖️', 'refused'], appealed: ['⚖️', 'appealed'], registered: ['🏛️', 'wrote down the new owner'], reveal: ['✉️', 'opened the sealed order'], filled: ['📈', 'matched the order'], unfilled: ['📉', 'did not match the order'], settled: ['🤝', 'saw shares and money change hands'], defaulted: ['⚠️', 'saw that one side has not delivered'], less: ['✏️', 'lowered the sum'], waive: ['🤝', 'gave up the payment'], collected: ['🛍️', 'handed it over at the counter'] })
const known = (e: string) => FACT[e] ?? FACT[e.replace(/_\d+$/, '_n')]
export const factIcon = (e: string) => known(e)?.[0] ?? '📌'
export const factText = (e: string, by = '') => by === 'salon' && e === 'arrived' ? 'welcomed the client' : by === 'clinic' && e === 'arrived' ? 'met the patient at the desk' : by === 'leg_2' && e === 'ready' ? 'said the parcel is waiting' : by === 'provider' && e === 'issued' ? 'gave the access' : by === 'agency' && e === 'issued' ? 'issued the paper' : by === 'landlord' && e === 'checked_in' ? 'let the tenant in' : by === 'guide' && e === 'checked_in' ? 'took the tourist on board' : e === 'accepted' && by === 'passenger' ? 'agreed with the bill' : known(e)?.[1] ?? 'reported “' + e.replaceAll('_', ' ') + '”'

const span = (ms: unknown) => { const s = Math.round(Number(ms) / 1000); return s < 120 ? s + ' seconds' : s < 7200 ? Math.round(s / 60) + ' minutes' : s < 172_800 ? Math.round(s / 3600) + ' hours' : Math.round(s / 86_400) + ' days' }
/** A condition of the plan in words. */
export function condition(c: unknown): string {
  const x = obj(c)
  const list = (v: unknown, w: string) => ((v as unknown[] | undefined) ?? []).map(y => { const t = condition(y); return Array.isArray(obj(y).any) && w === ' and ' ? '(' + t + ')' : t }).filter((t, i, all) => all.indexOf(t) === i).join(w)
  if (Array.isArray(x.any)) return list(x.any, ', or ')
  if (Array.isArray(x.all)) {
    const no = x.all.filter(y => obj(y).not), yes = x.all.filter(y => !obj(y).not)
    return list(yes, ' and ') + (no.length ? (yes.length ? ', unless ' : 'unless ') + no.map(y => condition(obj(y).not)).join(' or ') : '')
  }
  if (x.not) return 'unless ' + condition(x.not)
  if (x.cosigned) { const y = obj(x.cosigned); return `${the(String(y.by))} ${factText(String(y.fact), String(y.by))}${y.near ? ', and both devices met in person' : ', signed by both'}` }
  if (x.after) { const y = obj(x.after); return `${span(y.ms)} have passed since ${the(String(y.by))} ${factText(String(y.fact), String(y.by))}` }
  if (x.group) return obj(x.group).outcome === 'reached' ? 'the network has counted enough by the moment of the decision' : 'the network has counted too little by the moment of the decision'
  if (x.deadline && !Number(obj(x.deadline).ms)) return 'the money has come in'
  if (x.deadline) return `${span(obj(x.deadline).ms)} have passed since the payment`
  if (x.agree) { const y = obj(x.agree); return `all agree on the same settlement (${((y.by as string[] | undefined) ?? []).map(r => role(r).name.toLowerCase()).join(', ')})` }
  if (x.time) return `it is later than ${new Date(Number(obj(x.time).at)).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`
  if (x.payout) { const y = obj(x.payout); return `payout number ${Number(y.n) + 1} is ${y.is === 'released' ? 'made' : 'not needed any more'}` }
  if (x.deposited) return `${the(String(obj(x.deposited).by))} has put in the deposit it promised`
  if (x.posted) { const y = obj(x.posted), min = Number(y.min ?? 0); return y.field === 'cancelled' ? 'the station said the trip is cancelled' : y.field === 'late_min' && min ? `the station said it is ${min} minutes late or more` : y.field === 'late_min' ? `${y.ms ? span(y.ms) + ' have passed since ' : ''}the station said the trip has arrived` : 'a common fact is known' }
  if (typeof x.fact === 'string') return `${the(String(x.by))} ${factText(x.fact, String(x.by))}`
  return JSON.stringify(c)
}
/** The separate ways a condition can come true. */
export const ways = (c: unknown): string[] => (Array.isArray(obj(c).any) ? (obj(c).any as unknown[]).map(condition) : [condition(c)])

/** What a line of money in the deal is for. */
export function purpose(d: ChainDeal, l: Pick<MoneyLine, 'payout' | 'funder'>): string {
  const p = obj((d.plan.payouts as unknown[] | undefined)?.[l.payout])
  const travel = 'passenger' in d.keys && 'carrier' in d.keys
  if ('borrower' in d.keys && 'lender' in d.keys) return l.payout === 0 ? 'the borrower’s deposit, if the loan is not repaid' : l.payout === 1 ? 'the loan' : `payment ${l.payout - 1}`
  if ('insured' in d.keys && p.to !== 'arbiter') return p.to === 'insurer' ? `the premium for period ${l.payout + 1}` : p.from_deposit ? 'the sum in dispute' : 'the insurance payment'
  if ('saver' in d.keys) return l.payout === 0 ? 'the deposit' : l.payout === 1 ? 'the deposit with interest' : 'the guaranteed sum, if the bank does not pay'
  if ('carer' in d.keys && p.to === 'carer') return 'for the days, the rest comes back'
  if ('bidder' in d.keys && p.to === 'organizer') return 'the deposit of the bid: comes back unless the winner refuses'
  if ('buyer' in d.keys && 'supplier' in d.keys && p.to !== 'arbiter') return p.from_deposit ? 'the guarantee of the supplier' : l.funder === 'buyer' && l.payout > 0 ? 'the part that a late supplier loses' : 'supplier' === p.to && JSON.stringify(p.amount_from ?? '').includes('guarantee') ? 'the guarantee of the buyer' : 'for the goods'
  if ('exchanger' in d.keys) return p.to === 'exchanger' ? 'the money to change' : 'the other currency'
  if ('investor' in d.keys && 'venue' in d.keys && p.to === 'venue') return 'cover of the order: goes on to the exchange with the other side, or comes back'
  if ('employee' in d.keys && p.to === 'employee') return p.from_deposit ? 'a part of the salary in shares' : l.payout === 0 ? 'the salary' : 'the advance'
  if ('agency' in d.keys && 'person' in d.keys) return 'the payment of this month'
  if (!('arbiter' in d.keys) && Object.keys(d.keys).sort().join() === 'buyer,seller') return p.to === 'seller' ? 'for the shares' : 'the shares'
  if (p.from_deposits || p.to === 'arbiter') return `${l.funder in d.keys ? the(l.funder) + '’s part ' : ''}for the arbiter, if there is a dispute`
  if (p.from_deposit === d.plan.payer) return p.to === 'car' ? 'fee if the passenger does not come' : `${the(String(d.plan.payer))}’s security deposit`
  if (travel) return p.from_deposit ? 'compensation for a delay or a cancelled trip' : 'for the trip'
  if (p.from_deposit && 'leg_1' in d.keys) return `the declared value, if ${the(String(p.from_deposit))} loses the parcel`
  if (p.from_deposit === 'insurer' && p.to === 'clinic') return 'the insurer’s share of the visit'
  if (p.from_deposit && p.to === d.plan.payer && p.from_deposit !== 'insurer') return `compensation if ${the(String(p.from_deposit))} fails`
  if (p.from_deposit) return p.to === 'insurer' ? 'insurance premium' : p.from_deposit === 'insurer' ? 'cover if the goods are lost' : 'deposit'
  if (l.funder !== d.plan.payer) return 'guarantee deposit'
  return p.to === 'seller' ? 'for the goods' : p.to === 'host' ? ('author' in d.keys ? 'deposit for the listing' : 'for the stay') : p.to === 'landlord' ? 'rent' : p.to === 'operator' ? 'for the month' : p.to === 'agency' ? 'fee' : p.to === 'guide' ? 'for the trip' : p.to === 'organizer' && 'backer' in d.keys ? 'the pledge' : p.to === 'registry' ? (l.payout === 1 ? 'fee of the registry' : 'duty to the state') : p.to === 'seller' && 'registry' in d.keys ? 'the price' : p.to === 'contractor' ? 'for stage ' + (l.payout + 1) : p.to === 'network' ? 'for the rides of the day' : p.to === 'provider' ? 'for the access' : p.to === 'supplier' ? ((d.plan.payouts as unknown[]).length > 1 ? 'deposit against unpaid bills' : 'for the month') : p.to === 'leg_1' ? 'for the delivery' : p.to === 'leg_2' ? 'for keeping the parcel' : ['carrier', 'courier'].includes(String(p.to)) ? 'for the delivery' : (d.plan.payouts as unknown[]).slice(0, l.payout).some(x => obj(x).to === p.to && !obj(x).from_deposit) ? 'fee if nobody comes' : ({ car: 'for the ride', salon: 'for the visit', clinic: 'for the visit', owner: 'for the rent', organizer: 'for the tickets', kitchen_1: 'for the meals', kitchen_2: 'for the meals' } as Record<string, string>)[String(p.to)] ?? 'payment'
}
export const payee = (d: ChainDeal, l: Pick<MoneyLine, 'payout'>) => String(obj((d.plan.payouts as unknown[] | undefined)?.[l.payout]).to ?? '')

export const titleOf = (o: Order): string => {
  if (o.items.length) return o.items.map(i => i.title).join(', ')
  const t = o.terms
  if (o.title) return o.title
  if (o.sphere === 'repair') return `${String(t.item ?? 'A thing')}: ${String(t.work ?? 'repair')}`
  if (o.sphere === 'parking') return String(t.lot ?? 'Parking')
  if (o.sphere === 'commerce') return 'An order'
  return String(t.title ?? sphere(o.sphere).name)
}

export interface Explained { icon: string; title: string; plain: string; open: [string, string][]; hidden: [string, string][] }
const PERSON: [string, string] = ['Who did it', 'only a one-time key is visible: it belongs to this deal alone and leads to nobody']
/** An operation of the network: what it is, what a stranger learns from it and what stays hidden. */
export function explain(tx: ChainTx): Explained {
  const b = tx.body, f = obj(b.fact), r = String(b.role ?? f.role ?? '')
  const deal: [string, string][] = b.escrow || f.agreement ? [['Deal', String(b.escrow ?? f.agreement).replace('sha256:', '').slice(0, 16) + '…']] : []
  switch (tx.type) {
    case 'shield.mint': return { icon: '🏦', title: 'The bank puts money on the network', plain: 'A bank took money from a client’s account and issued the same sum on the network, one to one. The total of what a bank has issued is always public, so nobody can print money in secret.',
      open: [['Sum', (Number(b.amount) / 100).toLocaleString('en-US') + ' ' + String(b.currency)], ['Bank', tx.from.slice(-8)]], hidden: [['Whose money it is', 'the note is encrypted for its owner']] }
    case 'shield.escrow.open': return { icon: '🔐', title: 'Money is locked in a deal', plain: 'The payer locked the whole sum. From now on it belongs to nobody: neither side can take it back or grab it, only the conditions below decide.',
      open: [...deal, ['Roles', Object.keys(obj(b.keys)).map(x => role(x).name).join(', ')], ['Conditions of payment', 'written in the open, the network follows them by itself']],
      hidden: [['Sums', 'a zero-knowledge proof shows that the money is real and enough, without the number'], ['People and shops', 'one-time keys, different in every deal'], ['What is bought', 'the network never hears of it: only a fingerprint of the agreement is here']] }
    case 'shield.escrow.deposit': return { icon: '🧷', title: `${role(r).name} puts in a deposit`, plain: `${role(r).name} backs its promise with its own money. If it is at fault, the deposit pays for it; if all goes well, the deposit comes back.`,
      open: [...deal, ['Role', role(r).name], ...(Number(obj(b.inputs).total_min) ? [['At least', (Number(obj(b.inputs).total_min) / 100).toLocaleString('en-US') + ' — proven, as the agreement asks'] as [string, string]] : [])], hidden: [['Exact sum', 'hidden by a zero-knowledge proof'], PERSON] }
    case 'shield.escrow.fact': return { icon: factIcon(String(f.event)), title: `${role(r).name} ${factText(String(f.event), r)}`, plain: f.event === 'delivered' || obj(f.data).cosign ? 'Two devices met in person and both signed. This cannot be made up from afar, and nobody can deny it later.' : 'A signed statement. The network does not judge whether it is true: it only checks who has signed and what the conditions say about it.',
      open: [...deal, ['Statement', String(f.event)], ['Role', role(r).name], ...(obj(f.data).cosign ? [['Also signed by', role(String(obj(obj(f.data).cosign).role)).name] as [string, string]] : [])],
      hidden: [PERSON, ...(Object.keys(obj(b.openings)).length ? [['Sums in it', 'encrypted for the sides of the deal'] as [string, string]] : [])] }
    case 'shield.escrow.claim': { const back = obj(b.inputs).mode === 1; return { icon: back ? '↩️' : '💸', title: back ? 'Money goes back' : 'Money is paid out', plain: back ? 'The condition for this part has not come true, so whoever had put it in takes it back.' : 'The conditions have come true, and the receiver takes the money by itself. Nobody has to press “pay”.',
      open: [...deal, ['Part of the money', 'number ' + String(b.line)]], hidden: [['Sum', 'hidden by a zero-knowledge proof'], ['Who got it', 'a one-time key'], ['Where it went', 'a new encrypted note among all the others']] } }
    case 'purse.open': return { icon: '👨‍👩‍👧', title: 'A common purse is opened', plain: 'Several people keep money together. The network itself enforces their rules: who may spend how much alone and what needs the others.', open: [], hidden: [['Whose purse it is', 'the keys belong to this purse alone and lead to nobody'], ['How much is in it', 'hidden']] }
    case 'purse.motion': return { icon: '🗳️', title: 'A question is put to the vote', plain: 'One of the members of a common purse proposes a decision. The network counts the votes.', open: [], hidden: [['What it is about', 'only a fingerprint of the text is visible']] }
    case 'purse.vote': return { icon: '🗳️', title: 'A vote', plain: 'A member of a common purse has voted. When there are enough votes, the decision comes into force by itself.', open: [], hidden: [['Who voted', 'only a key of this purse is visible']] }
    case 'purse.change': return { icon: '📜', title: 'New rules of a common purse', plain: 'The members have agreed on new rules, and from this block the network follows them.', open: [], hidden: [] }
    case 'group.open': return { icon: '👥', title: 'A group is opened', plain: 'The organizer says how many people or how much money is needed and by what moment. From now on the network counts by itself.', open: [], hidden: [] }
    case 'group.sum': return { icon: '🧮', title: 'Enough has been gathered', plain: 'A proof that the sum of all parts has reached the target. The sum of each person stays hidden.', open: [], hidden: [['Who gave how much', 'hidden by a zero-knowledge proof']] }
    case 'group.join': return { icon: '👥', title: 'One more in the group', plain: 'The network counts this deal in the group and will say by itself if there is enough. Who has joined and with how much stays hidden.', open: deal, hidden: [['Who has joined', 'only a fingerprint of the deal is visible'], ['Sum', 'hidden by a zero-knowledge proof']] }
    case 'shield.escrow.spend': return { icon: '💳', title: 'A thing pays from its allowance', plain: 'A device spends the money its owner has set aside for it. The network itself does not let it spend more or on something else.', open: [...deal, ['Roles', Object.keys(obj(b.keys)).map(x => role(x).name).join(', ')]], hidden: [['Sum', 'hidden by a zero-knowledge proof'], PERSON] }
    case 'shield.transfer': return { icon: '✉️', title: 'A private transfer', plain: 'Somebody has sent money to somebody. The network has only checked that no money has appeared or disappeared.', open: [], hidden: [['Sum', 'hidden by a zero-knowledge proof'], ['From whom', 'hidden'], ['To whom', 'hidden']] }
    case 'fact.post': { const v = obj(b.values), late = Number(v.late_min); return { icon: '📢', title: v.cancelled ? 'A station: the trip is cancelled' : 'late_min' in v ? `A station: ${late ? late + ' minutes late' : 'on time'}` : 'A common fact is posted', plain: 'Said once, for everybody. All the deals that depend on it are settled by the network at that moment, and nobody has to ask for a compensation.', open: Object.entries(v).map(([k, x]) => [k.replaceAll('_', ' '), String(x)] as [string, string]), hidden: [['Which deals it concerns', 'nobody sees how many people were on board or who they are']] } }
    case 'document.revoke': return { icon: '🗝️', title: 'A document is revoked', plain: 'A document is not valid any more, for example the key to a hotel room after the check-out. Every door and every service learns it at once.', open: [], hidden: [['What document it was', 'only a fingerprint is visible'], ['Whose it was', 'hidden']] }
    case 'passport.bind': return { icon: '🪪', title: 'A passport is attached to a key', plain: 'A verifier has checked who this is, and the network remembers that the check took place.', open: [], hidden: [['Name and documents', 'they never reach the network']] }
    case 'reserve.attest': return { icon: '📜', title: 'An auditor confirms the bank’s reserve', plain: 'An independent auditor states how much real money the bank holds. The network does not let the bank issue more than that.', open: [['Reserve', (Number(b.amount) / 100).toLocaleString('en-US') + ' ' + String(b.currency)]], hidden: [] }
    case 'issue': return { icon: '🏦', title: 'The bank issues money in the open', plain: 'Money for an open account: here it is for the stake of an arbiter, which everybody must be able to see.', open: [['Sum', (Number(b.amount) / 100).toLocaleString('en-US') + ' ' + String(b.currency)], ['To', String(b.to).slice(-8)]], hidden: [] }
    case 'stake.lock': if (b.purpose === 'reserve') return { icon: '🛡️', title: 'A reserve is locked', plain: 'An insurer, a bank or a guarantee fund locks its own money behind what it promises to people. Judges can take it for whoever has not been paid.', open: [['Sum', (Number(b.amount) / 100).toLocaleString('en-US')]], hidden: [] }
      return { icon: '⚖️', title: 'An arbiter locks a stake', plain: 'Those who judge others risk their own money. If an arbiter is proven biased, the stake is taken.', open: [['Sum', (Number(b.amount) / 100).toLocaleString('en-US') + ' ' + String(b.currency)], ['Purpose', String(b.purpose ?? '')]], hidden: [] }
    case 'stake.add': return { icon: '🛡️', title: 'A reserve is topped up', plain: 'An insurer or a bank adds its own money to the reserve behind its promises.', open: [['Sum', (Number(b.amount) / 100).toLocaleString('en-US')]], hidden: [] }
    case 'stake.promise': return { icon: '🧮', title: 'An insurer or a bank states what it owes', plain: 'The sum of everything promised to people. The network does not take a sum the reserve cannot bear, and everybody checks that their own promise is in it.', open: [['Promised in all', (Number(b.total) / 100).toLocaleString('en-US')]], hidden: [['To whom and how much', 'only a fingerprint of the list; each person gets a proof about their own promise']] }
    case 'stake.resolve': return { icon: '🔨', title: b.action === 'slash' ? 'A stake is taken away' : 'A stake is given back', plain: 'The decision about a stake is public: everybody sees at once that this arbiter is no longer trusted.', open: [['Decision', String(b.action)]], hidden: [] }
    default: return { icon: '📦', title: tx.type.replaceAll('.', ' '), plain: 'An operation of the network.', open: deal, hidden: [] }
  }
}
