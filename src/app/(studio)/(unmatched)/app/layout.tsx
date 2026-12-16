/**
 * Unknown addresses under /app live in this separate route group so that they sit outside the
 * console's loading.tsx. That loading boundary makes Next stream the page, which sends the
 * status line (200) before a page inside it can call notFound(). Here the not-found decision
 * is made before anything is sent, so the response is a real 404. The page still gets the
 * console's own frame: this layout is the console layout.
 */
export { default, metadata } from '../../app/layout';
