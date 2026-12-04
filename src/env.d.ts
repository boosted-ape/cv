/// <reference types="astro/client" />

declare global {
  interface Window {
    toggleTheme: () => "light" | "dark";
  }
}

export {};
