// Projects and their media files, kept in this browser's IndexedDB.
const db = new Promise((resolve, reject) => {
  const open = indexedDB.open('snipflow', 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore('projects', { keyPath: 'id', autoIncrement: true });
    open.result.createObjectStore('media', { keyPath: 'id', autoIncrement: true }).createIndex('project', 'project');
  };
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
db.catch(() => {}); // each call below reports it

async function run(store, mode, action) {
  const tx = (await db).transaction(store, mode);
  return new Promise((resolve, reject) => {
    const request = action(tx);
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('storage failed'));
  });
}

export const listProjects = async () =>
  (await run('projects', 'readonly', tx => tx.objectStore('projects').getAll())).sort((a, b) => b.updated - a.updated);
export const saveProject = project => run('projects', 'readwrite', tx => tx.objectStore('projects').put(project));
export const saveMedia = record => run('media', 'readwrite', tx => tx.objectStore('media').put(record));
export const projectMedia = id => run('media', 'readonly', tx => tx.objectStore('media').index('project').getAll(id));
export const deleteMedia = id => run('media', 'readwrite', tx => tx.objectStore('media').delete(id));
export const deleteProject = id => run(['projects', 'media'], 'readwrite', tx => {
  tx.objectStore('projects').delete(id);
  tx.objectStore('media').index('project').openKeyCursor(id).onsuccess = e => {
    const cursor = e.target.result;
    if (!cursor) return;
    tx.objectStore('media').delete(cursor.primaryKey);
    cursor.continue();
  };
});
