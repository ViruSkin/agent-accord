import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { TooltipProvider } from '#/components/ui/tooltip'
import { WorldProvider } from '#/hooks/use-world'
import appCss from '../styles.css?url'

export const Route = createRootRoute({
  head: () => ({
    meta: [{ charSet: 'utf-8' }, { name: 'viewport', content: 'width=device-width, initial-scale=1' }, { title: 'Accord · live demo' }],
    links: [{ rel: 'stylesheet', href: appCss }],
  }),
  shellComponent: RootDocument,
})

const hubUrl = () => {
  if (typeof window === 'undefined') return ''
  const q = new URLSearchParams(window.location.search).get('hub')
  // the hub listens on IPv4 loopback; "localhost" may resolve to ::1 in the browser
  const host = window.location.hostname === 'localhost' ? '127.0.0.1' : window.location.hostname
  return q ?? 'ws://' + host + ':7950/live'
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
