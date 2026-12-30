import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { TooltipProvider } from '#/components/ui/tooltip'
import { WorldProvider } from '#/hooks/use-world'
import appCss from '../styles.css?url'

export const Route = createRootRoute({
  head: () => ({
    meta: [{ charSet: 'utf-8' }, { name: 'viewport', content: 'width=device-width, initial-scale=1' }, { title: 'Agent Accord · live demo' }],
    links: [{ rel: 'stylesheet', href: appCss }],
  }),
  shellComponent: RootDocument,
})

const hubUrl = () => {
  if (typeof window === 'undefined') return ''
  // the hub prints the link with its address and token after #: this part is not sent to any server; it is remembered for the tab
  const q = new URLSearchParams(window.location.hash.slice(1)).get('hub')
  if (q) {
    sessionStorage.setItem('hub', q)
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
  }
  // the public view serves the screen and the stream at one address
  if (!q && window.location.port !== '3000') return (window.location.protocol === 'https:' ? 'wss://' : 'ws://') + window.location.host + '/live'
  // the hub listens on IPv4 loopback; "localhost" may resolve to ::1 in the browser
  const host = window.location.hostname === 'localhost' ? '127.0.0.1' : window.location.hostname
  return q ?? sessionStorage.getItem('hub') ?? 'ws://' + host + ':7950/live'
}

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head><HeadContent /></head>
      <body>
        <WorldProvider url={hubUrl()}>
          <TooltipProvider>{children}</TooltipProvider>
        </WorldProvider>
        <Scripts />
      </body>
    </html>
  )
}
