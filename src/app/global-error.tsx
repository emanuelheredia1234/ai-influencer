'use client';

/*
 * Last resort: replaces the whole document when the root layout itself fails, so it cannot
 * rely on the app's stylesheet or fonts.
 */
export default function GlobalError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: 'system-ui, sans-serif', background: '#f4f5f8', color: '#1b1740' }}>
        <main style={{ maxWidth: '32rem', margin: '0 auto', padding: '4rem 1.25rem' }}>
          <title>Error · AI Influencer Studio</title>
          <h1 style={{ fontSize: '1.5rem', lineHeight: '2rem', margin: 0 }}>The app could not be loaded</h1>
          <p style={{ color: '#4b5565', lineHeight: '1.5rem' }}>Something failed on our side. Try again in a moment.</p>
          <button
            type="button"
            onClick={() => retry()}
            style={{
              minHeight: '44px',
              padding: '0 1rem',
              border: 0,
              borderRadius: '0.5rem',
              background: '#4f3db8',
              color: '#ffffff',
              fontSize: '1rem',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
