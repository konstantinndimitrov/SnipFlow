// The same headers as vercel.json: they let speech recognition use several CPU threads.
const headers = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
export default { server: { headers }, preview: { headers }, worker: { format: 'es' }, build: { target: 'esnext' } };
