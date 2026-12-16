import path from 'node:path';

// Tailwind looks for class names under src only. Scanning the whole project root also walks
// Replit's .local and .config folders, whose links into the Nix store make Turbopack stop with
// "loader path is outside configured roots".
const config = {
  plugins: {
    '@tailwindcss/postcss': {
      base: path.resolve(process.cwd(), 'src'),
    },
  },
};

export default config;
