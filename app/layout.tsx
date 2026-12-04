import type { Metadata, Viewport } from 'next';
import './globals.css';

export const viewport: Viewport = {
  themeColor: '#03080b',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  viewportFit: 'cover',
};

export const metadata: Metadata = {
  title: 'NIZAR QUANT SCALPER | محرك العقود الآجلة الكمي',
  description:
    'نظام تداول كمي متعدد المنصات لعقود Binance USD-M Futures وMEXC Futures يعتمد على خرائط السيولة، تدفق الأوامر، والتعلم الآلي.',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'NizarQuant',
  },
  icons: {
    icon: '/icon.svg',
    apple: '/apple-touch-icon.png',
  },
  openGraph: {
    title: 'NIZAR QUANT SCALPER',
    description: 'Multi-Exchange Adaptive Mathematical Engine for Binance USD-M & MEXC Futures.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'NIZAR QUANT SCALPER',
    description: 'Multi-Exchange Adaptive Mathematical Engine for Binance USD-M & MEXC Futures.',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="ar"
      dir="rtl"
      className="dark"
    >
      <body
        suppressHydrationWarning
        className="min-h-screen bg-[#03080b] text-slate-50 font-[family-name:var(--font-cairo)] antialiased selection:bg-emerald-500/30"
      >
        {children}
      </body>
    </html>
  );
}
