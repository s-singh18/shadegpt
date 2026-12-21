import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Press_Start_2P, Space_Grotesk } from "next/font/google";
import "@near-wallet-selector/modal-ui/styles.css";
import { AccountDrawerProvider } from "@/components/account/AccountDrawer";
import { Header } from "@/components/Header";
import { Providers } from "@/components/Providers";
import { Sidebar, SidebarProvider } from "@/components/Sidebar";
import "./globals.css";

// Fonts are downloaded at build time and served from this origin (no third-party requests).
const spaceGrotesk = Space_Grotesk({ subsets: ["latin"], variable: "--font-space-grotesk" });
const jetbrains = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains" });
// Arcade pixel face for the wordmark, headings and labels only; body text stays readable.
const pressStart = Press_Start_2P({ weight: "400", subsets: ["latin"], variable: "--font-press-start" });

export const metadata: Metadata = {
  title: { default: "ShadeGPT.AI · private AI trading on NEAR", template: "%s · ShadeGPT.AI" },
  description: "Encrypted strategy vaults: a TEE agent trades your confidential NEAR Intents balance within hard limits you set.",
  referrer: "no-referrer",
};

export const viewport: Viewport = { themeColor: "#0d0626" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${spaceGrotesk.variable} ${jetbrains.variable} ${pressStart.variable} h-full antialiased`}>
      <body className="min-h-dvh">
        <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:bg-panel focus:px-3 focus:py-2">
          Skip to content
        </a>
        <Providers>
          <AccountDrawerProvider>
            <SidebarProvider>
              {/* Sidebar left (collapsible rail on desktop, drawer on mobile); header and page to its right. */}
              <div className="flex min-h-dvh">
                <Sidebar />
                <div className="flex min-w-0 flex-1 flex-col">
                  <Header />
                  <main id="main" className="mx-auto w-full max-w-7xl px-4 pb-24 pt-6 sm:px-6">
                    {children}
                  </main>
                </div>
              </div>
            </SidebarProvider>
          </AccountDrawerProvider>
        </Providers>
      </body>
    </html>
  );
}
