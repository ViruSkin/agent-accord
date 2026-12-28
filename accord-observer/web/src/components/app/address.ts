export type Addr = { street?: string; house?: string; flat?: string; postal_code?: string; recipient?: string; phone?: string }
export const addrLine = (a: Addr) => [a.house, a.flat, a.street].filter(Boolean).join(', ') + (a.postal_code ? ', Phuket ' + a.postal_code : '')
