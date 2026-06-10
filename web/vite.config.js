import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base './' so the built app works from file:// or any subpath (GitHub Pages)
export default defineConfig({
  plugins: [react()],
  base: './',
});
