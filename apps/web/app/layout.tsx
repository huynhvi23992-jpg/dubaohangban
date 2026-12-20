import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { themeInitScript } from '@/components/theme';
import { ToastProvider } from '@/components/toast';
import { SessionProvider } from '@/lib/hooks';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'ModelForge', template: '%s · ModelForge' },
  description: 'Xây dựng, huấn luyện, triển khai và giám sát mô hình AI từ mô tả ngôn ngữ tự nhiên.',
};

export const viewport: Viewport = { width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="vi" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="font-sans antialiased">
        <SessionProvider>
          <ToastProvider>{children}</ToastProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
