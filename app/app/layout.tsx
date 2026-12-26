import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import { JetBrains_Mono, Press_Start_2P, Space_Grotesk } from "next/font/google";
import { AccountDrawerProvider } from "@/components/account/AccountDrawer";
import { AgentChatDock, AgentChatFloating } from "@/components/chat/AgentChat";
import { AgentChatProvider } from "@/components/chat/AgentChatProvider";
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
  title: { default: "ShadeGPT.AI · private AI trading on Solana", template: "%s · ShadeGPT.AI" },
  description: "Encrypted strategies: a TEE agent trades your Solana vault within hard limits you set, and only your wallet can withdraw.",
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
              <AgentChatProvider>
                {/* Sidebar left (collapsible rail on desktop, drawer on mobile); header and page to its right,
                    and Agent chat's column right of the page when it is docked. */}
                <div className="flex min-h-dvh">
                  <Sidebar />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <Header />
                    <div className="flex min-w-0 flex-1">
                      <main id="main" className="mx-auto w-full min-w-0 max-w-7xl px-4 pb-24 pt-6 sm:px-6">
                        {children}
                      </main>
                      {/* Suspense: the chat reads the pathname, which only exists at request time. */}
                      <Suspense fallback={null}>
                        <AgentChatDock />
                      </Suspense>
                    </div>
                  </div>
                </div>
                <Suspense fallback={null}>
                  <AgentChatFloating />
                </Suspense>
              </AgentChatProvider>
            </SidebarProvider>
          </AccountDrawerProvider>
        </Providers>
      </body>
    </html>
  );
}
