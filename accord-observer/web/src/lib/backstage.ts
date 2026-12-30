// Those who make the trade between strangers possible: what each kind does, what it can never do and how much it has done.
import type { WorldStore } from './store'
import type { Did, ParticipantInfo } from './types'

export interface Kind { role: string; icon: string; name: string; /** In one line. */ does: string; job: string; cannot: string; /** Label and the counters it sums up. */ counts: [string, string[]][] }
export const KINDS: Kind[] = [
  { role: 'indexer', icon: '🔎', name: 'Indexers', does: 'Find who sells what',
    job: 'Reads the open catalogs of shops, drivers, clinics and answers searches. Anybody may start one: with its own categories, for its own city or trade.',
    cannot: 'It does not own the catalogs, takes no part in a deal and cannot hide a shop from the world: the agent asks several indexers at once, and leaves a bad one.',
    counts: [['searches answered', ['>indexer.results']], ['catalogs it reads', ['<indexer.register']], ['updates received', ['<accord.log.push']]] },
  { role: 'verifier', icon: '🪪', name: 'Verifiers', does: 'Check people and firms',
    job: 'Looks at the documents once and issues a digital passport. After that anybody can check it in a moment, without asking for the documents again.',
    cannot: 'It does not learn where the passport is shown. A person can prove one thing, for example the age, and show nothing else.',
    counts: [['applications checked', ['<verifier.apply']]] },
  { role: 'accreditor', icon: '🏛️', name: 'Accreditors', does: 'Say which verifiers and arbiters to trust',
    job: 'Keeps the public list of verifiers and arbiters. In life it is a state or an association of a trade. If somebody is struck off the list, everybody learns it at once.',
    cannot: 'It sees no people, no deals and no money. Everybody decides for themselves which accreditors to trust.',
    counts: [['verifiers accredited', ['+accord.accreditation']], ['arbiters accredited', ['+accord.accreditation.arbiter']]] },
  { role: 'issuer', icon: '🏦', name: 'Issuers', does: 'Bring money into the network',
    job: 'A bank takes money from the client’s account at the moment of a purchase and issues the same sum on the network, one to one. A depository does the same with shares.',
    cannot: 'It cannot issue more than an independent check has confirmed, and does not see what the money is spent on.',
    counts: [['payments funded', ['>issuer.funded']], ['paid out to accounts', ['>issuer.cashed']]] },
  { role: 'ledger', icon: '⛓️', name: 'The network', does: 'Keeps the money until the conditions come true',
    job: 'Locks the money of a deal and pays it out by conditions both sides have signed. There are no fees and nobody to call: it only checks signatures and rules.',
    cannot: 'It does not know who pays whom and how much: it checks proofs instead of sums.',
    counts: [['blocks', ['#blocks']], ['news about deals sent', ['>chain.deal']]] },
  { role: 'arbiter', icon: '⚖️', name: 'Arbiters', does: 'Settle disputes',
    job: 'If something goes wrong, one is drawn by lot from those both sides trust. It reads the evidence and rules, and the network pays by the ruling. It keeps a stake that it can lose.',
    cannot: 'It cannot take the money: it only chooses between the outcomes named in the agreement. Without a dispute it does not see the deal.',
    counts: [['prices named', ['>node.quote']], ['disputes received', ['<arbiter.dispute']], ['cases led', ['>arbiter.case']]] },
  { role: 'insurer', icon: '🛡️', name: 'Insurers', does: 'Pay if something breaks',
    job: 'For a small premium puts its own money into the deal beforehand. If the parcel is lost or broken, the buyer is paid from it at once.',
    cannot: 'It cannot delay or refuse a payment: the money already lies in the network, and the ruling opens it.',
    counts: [['prices named', ['>node.quote']], ['deals insured', ['<agreement.complete']]] },
  { role: 'auditor', icon: '🔏', name: 'Authorities', does: 'Open a deal, only under a warrant',
    job: 'A court, a tax authority and a central bank each keep a share of a key. Under a warrant of the court two of them together can open one deal.',
    cannot: 'One alone opens nothing, and every opening is written down where everybody can see it. Nobody can look through all the deals.',
    counts: [['shares given under a warrant', ['+audit.disclosed']], ['keys given to wallets', ['<audit.tagkey']]] },
  { role: 'storage', icon: '🗄️', name: 'Storages', does: 'Keep catalogs online',
    job: 'Keeps copies of catalogs and files and gives them out while the owner is offline or has too many visitors.',
    cannot: 'It cannot change a word: everything is signed by its author. Private records reach it closed.',
    counts: [['catalogs mirrored', ['>storage.mirroring']], ['updates received', ['<accord.log.push']]] },
  { role: 'gateway', icon: '🚪', name: 'Gateways', does: 'Let any AI in',
    job: 'Connects the AI a person already uses to the network. The keys stay with the person, and big decisions wait for their “yes”.',
    cannot: 'The AI behind it never gets the keys and cannot spend above the limits its person has set.',
    counts: [['messages sent', ['>agreement.propose', '>indexer.search', '>node.quote.request', '>device.grant', '>device.answer']], ['answers from things', ['<device.status']]] },
]
export const kindOf = (role: string) => KINDS.find(k => k.role === role)
export const isBackstage = (role: string) => !!kindOf(role)
/** Whose messages are its messages: a gateway speaks for its person. */
export const actsAs = (p: ParticipantInfo): Did => (p.profile?.acts_as as Did | undefined) ?? p.did
export const done = (store: WorldStore, ps: ParticipantInfo[], keys: string[]) => keys[0] === '#blocks' ? store.blocks.at(-1)?.height ?? 0 : ps.reduce((s, p) => { const t = store.tally.get(actsAs(p)); return s + keys.reduce((n, k) => n + (t?.[k] ?? 0), 0) }, 0)
export const ofKind = (store: WorldStore, role: string) => store.registry.participants.filter(p => p.role === role)
