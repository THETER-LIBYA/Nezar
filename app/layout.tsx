import type { Metadata, Viewport } from 'next';
import { Cairo, Plus_Jakarta_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css';

const cairo = Cairo({
  subsets: ['arabic', 'latin'],
  weight: ['400', '600', '700'],
  variable: '--font-cairo',
  display: 'swap',
});

const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['500', '600', '700', '800'],
  variable: '--font-jakarta',
  display: 'swap',
});

const jetbrains = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['500', '600', '700'],
  variable: '--font-mono',
  display: 'swap',
});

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
    'نظام تداول كمي متقدم لعقود Binance USD-M Futures يعتمد على خرائط السيولة، تدفق الأوامر، والتعلم الآلي.',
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
    description: 'Adaptive Mathematical Futures Engine for Binance USD-M Futures.',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'NIZAR QUANT SCALPER',
    description: 'Adaptive Mathematical Futures Engine for Binance USD-M Futures.',
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="ar"
      dir="rtl"
      className={`${cairo.variable} ${jakarta.variable} ${jetbrains.variable} dark`}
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
