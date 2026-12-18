import type { Metadata, Viewport } from "next";
import "./globals.css";
import { ServiceWorker } from "../components/ServiceWorker";

export const metadata: Metadata = {
  title: "Brain dump",
  description: "Dump anything: voice in English and Indic languages, text, links, photos and files.",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Brain dump", statusBarStyle: "default" },
  icons: { icon: "/icons/192", apple: "/icons/180" },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f6f6f3" },
    { media: "(prefers-color-scheme: dark)", color: "#121211" },
  ],
};

// Set the saved theme before first paint, so dark mode never flashes light.
const THEME = `try{var t=JSON.parse(localStorage.getItem("theme")||'"system"');if(t!=="system")document.documentElement.setAttribute("data-theme",t)}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME }} />
      </head>
      <body>
        {children}
        <ServiceWorker />
      </body>
    </html>
  );
}
