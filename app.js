/* أرشيف العمل — app logic. Offline only: no network calls anywhere. */
(function () {
  'use strict';

  /* =========================================================
     Helpers
     ========================================================= */
  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function uid() {
    return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function todayISO() {
    var d = new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  var AR_DAYS = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
  var AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

  function parseISO(iso) {
    if (!iso || typeof iso !== 'string') return null;
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function longDate(iso) {
    var d = parseISO(iso);
    if (!d) return 'بدون تاريخ';
    return AR_DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + AR_MONTHS[d.getMonth()] + ' ' + d.getFullYear();
  }

  function shortDate(iso) {
    var d = parseISO(iso);
    if (!d) return 'بدون تاريخ';
    return d.getDate() + ' ' + AR_MONTHS[d.getMonth()] + ' ' + d.getFullYear();
  }

  function humanSize(bytes) {
    if (!bytes || bytes < 0) return '0';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function toast(msg) {
    var host = $('#toasts');
    if (!host) return;
    var el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(function () {
      el.style.transition = 'opacity .3s ease';
      el.style.opacity = '0';
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 320);
    }, 2600);
  }

  function confirmDialog(title, text, okLabel, danger) {
    return new Promise(function (resolve) {
      var host = $('#modal-host');
      host.innerHTML =
        '<div class="modal-back"><div class="modal" role="dialog" aria-modal="true">' +
        '<h3>' + esc(title) + '</h3><p>' + esc(text) + '</p>' +
        '<div class="actions">' +
        '<button class="btn" type="button" data-act="cancel">إلغاء</button>' +
        '<button class="btn ' + (danger ? 'btn-danger' : 'btn-primary') + '" type="button" data-act="ok">' + esc(okLabel || 'تأكيد') + '</button>' +
        '</div></div></div>';
      function close(v) { host.innerHTML = ''; resolve(v); }
      host.querySelector('[data-act="cancel"]').addEventListener('click', function () { close(false); });
      host.querySelector('[data-act="ok"]').addEventListener('click', function () { close(true); });
      host.querySelector('.modal-back').addEventListener('click', function (e) {
        if (e.target === e.currentTarget) close(false);
      });
    });
  }

  /* =========================================================
     Storage
     fs  : a real folder on disk (File System Access API), the
           archive itself. Falls back to idb, then localStorage.
     ========================================================= */
  var DB_NAME = 'work-archive';
  var DB_VER = 2;
  var backend = { kind: null, db: null, dir: null, pending: null };
  var mem = { records: {}, folders: {}, blobs: {} };

  function idbReq(r) {
    return new Promise(function (res, rej) {
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }

  function openIDB() {
    return new Promise(function (res, rej) {
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VER); } catch (e) { rej(e); return; }
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; rej(new Error('timeout')); } }, 4000);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('entries')) {
          var es = db.createObjectStore('entries', { keyPath: 'id' });
          es.createIndex('date', 'date');
        }
        if (!db.objectStoreNames.contains('people')) db.createObjectStore('people', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('photos')) {
          var ps = db.createObjectStore('photos', { keyPath: 'id' });
          ps.createIndex('entryId', 'entryId');
        }
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = function () { if (done) return; done = true; clearTimeout(timer); res(req.result); };
      req.onerror = function () { if (done) return; done = true; clearTimeout(timer); rej(req.error || new Error('idb')); };
      req.onblocked = function () { if (done) return; done = true; clearTimeout(timer); rej(new Error('blocked')); };
    });
  }

  function idbMeta(key, value) {
    if (!backend.db) return Promise.resolve(null);
    var t = backend.db.transaction('meta', value === undefined ? 'readonly' : 'readwrite');
    var st = t.objectStore('meta');
    if (value === undefined) {
      return idbReq(st.get(key)).then(function (row) { return row ? row.value : null; });
    }
    return idbReq(st.put({ key: key, value: value }));
  }

  var LS = {
    ENTRIES: 'wa.entries.v1', PEOPLE: 'wa.people.v1', PHOTO: 'wa.photo.v1.',
    read: function (k, d) { try { var r = localStorage.getItem(k); return r ? JSON.parse(r) : d; } catch (e) { return d; } },
    write: function (k, v) { localStorage.setItem(k, JSON.stringify(v)); }
  };

  /* ---------- folder helpers ---------- */
  async function fsEntriesDir(create) {
    return backend.dir.getDirectoryHandle('entries', { create: !!create });
  }

  async function fsEntryDir(entryId, create) {
    var name = mem.folders[entryId];
    if (!name) {
      var rec = mem.records[entryId];
      if (!rec) return null;
      name = rec._folder;
    }
    if (!name) return null;
    var root = await fsEntriesDir(create);
    return root.getDirectoryHandle(name, { create: !!create });
  }

  async function fsWrite(dir, name, data) {
    var fh = await dir.getFileHandle(name, { create: true });
    var w = await fh.createWritable();
    await w.write(data);
    await w.close();
  }

  async function fsReadJSON(dir, name) {
    var fh = await dir.getFileHandle(name);
    var f = await fh.getFile();
    return JSON.parse(await f.text());
  }

  function sortEntries(rows) {
    return rows.sort(function (a, b) {
      if (a.date === b.date) return (b.createdAt || 0) - (a.createdAt || 0);
      return a.date < b.date ? 1 : -1;
    });
  }

  async function idbSaveEntry(entry, photos, removed) {
    var db = backend.db;
    if (!db) throw new Error('no idb');
    await idbReq(db.transaction('entries', 'readwrite').objectStore('entries').put(entry));
    var t2 = db.transaction('photos', 'readwrite');
    var st = t2.objectStore('photos');
    (removed || []).forEach(function (p) { st.delete(p.id); });
    photos.forEach(function (p, i) {
      st.put({
        id: p.id, entryId: entry.id, order: i, name: p.name || '', type: p.type || 'image/jpeg',
        data: p.data, thumb: p.thumb || p.data, width: p.width || 0, height: p.height || 0
      });
    });
    await new Promise(function (res, rej) { t2.oncomplete = res; t2.onerror = function () { rej(t2.error); }; });
  }

  async function fsWriteEntry(entry, photos) {
    var root = await fsEntriesDir(true);
    var folder = entry.date + '-' + String(entry.id).slice(-6);
    var old = mem.folders[entry.id];
    var dir = await root.getDirectoryHandle(folder, { create: true });
    var rec = {
      id: entry.id, date: entry.date, type: entry.type, title: entry.title,
      notes: entry.notes || '', people: entry.people || [],
      createdAt: entry.createdAt || 0, updatedAt: entry.updatedAt || 0, photos: []
    };
    for (var i = 0; i < photos.length; i++) {
      var p = photos[i];
      var fn = 'photo-' + (i + 1) + '.jpg', tn = 'thumb-' + (i + 1) + '.jpg';
      await fsWrite(dir, fn, p.data);
      await fsWrite(dir, tn, p.thumb || p.data);
      rec.photos.push({
        id: p.id, order: i, name: p.name || '', type: p.type || 'image/jpeg',
        width: p.width || 0, height: p.height || 0, file: fn, thumb: tn
      });
    }
    await fsWrite(dir, 'record.json', JSON.stringify(rec, null, 2));
    if (old && old !== folder) { try { await root.removeEntry(old, { recursive: true }); } catch (e) {} }
    rec._folder = folder;
    mem.records[entry.id] = rec;
    mem.folders[entry.id] = folder;
  }

  async function flushPendingToFolder() {
    if (backend.kind !== 'fs' || !backend.db) return 0;
    var rows = [];
    try {
      rows = await idbReq(backend.db.transaction('entries', 'readonly').objectStore('entries').getAll());
    } catch (e) { return 0; }
    var n = 0;
    for (var k = 0; k < (rows || []).length; k++) {
      var e = rows[k];
      if (mem.records[e.id]) continue;
      try {
        var idx = backend.db.transaction('photos', 'readonly').objectStore('photos').index('entryId');
        var pics = await idbReq(idx.getAll(IDBKeyRange.only(e.id)));
        await fsWriteEntry(e, (pics || []).sort(function (a, b) { return (a.order || 0) - (b.order || 0); }));
        n++;
      } catch (err) { /* keep it on the device */ }
    }
    if (n) { await store.loadFS(); store.fsBroken = false; }
    return n;
  }

  var store = {
    kind: null,
    fsBroken: false,
    lastFsError: '',

    useDeviceStorage: function () {
      var k = backend.db ? 'idb' : 'ls';
      store.kind = backend.kind = k;
      store.fsBroken = false;
      if (backend.db) idbMeta('mode', 'device');
      return Promise.resolve(k);
    },

    supportsFolder: function () { return typeof window.showDirectoryPicker === 'function'; },

    init: function () {
      var self = this;
      return openIDB().then(function (db) {
        backend.db = db;
        return idbMeta('dirHandle');
      }).catch(function () {
        backend.db = null;
        return null;
      }).then(async function (handle) {
        var deviceMode = false;
        if (backend.db) {
          try { deviceMode = (await idbMeta('mode')) === 'device'; } catch (e) {}
        }
        if (deviceMode) {
          self.kind = backend.kind = backend.db ? 'idb' : 'ls';
          return;
        }
        if (handle && handle.queryPermission) {
          try {
            var perm = await handle.queryPermission({ mode: 'readwrite' });
            if (perm === 'granted') {
              backend.dir = handle;
              self.kind = backend.kind = 'fs';
              await store.loadFS();
              return;
            }
            backend.pending = handle;
            self.kind = backend.kind = 'fs-pending';
            return;
          } catch (e) { /* fall through */ }
        }
        if (self.supportsFolder() && backend.db) {
          self.kind = backend.kind = 'unset';
          return;
        }
        if (backend.db) { self.kind = backend.kind = 'idb'; return; }
        try {
          localStorage.setItem('wa.probe', '1'); localStorage.removeItem('wa.probe');
          self.kind = backend.kind = 'ls';
        } catch (e) { self.kind = backend.kind = 'none'; }
      });
    },

    /* ---------- folder lifecycle ---------- */
    chooseFolder: async function () {
      var dir = await window.showDirectoryPicker({ id: 'work-archive', mode: 'readwrite', startIn: 'documents' });
      backend.dir = dir;
      backend.pending = null;
      store.kind = backend.kind = 'fs';
      await idbMeta('dirHandle', dir);
      await idbMeta('mode', 'folder');
      await fsEntriesDir(true);
      try { await dir.getFileHandle('people.json'); }
      catch (e) { await fsWrite(dir, 'people.json', '[]'); }
      await store.loadFS();
    },

    reattach: async function () {
      var handle = backend.pending || backend.dir;
      if (!handle) throw new Error('no handle');
      var perm = await handle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') throw new Error('denied');
      backend.dir = handle;
      backend.pending = null;
      store.kind = backend.kind = 'fs';
      await store.loadFS();
    },

    loadFS: async function () {
      mem.records = {}; mem.folders = {}; mem.blobs = {};
      var root = await fsEntriesDir(true);
      for await (var item of root.entries()) {
        var h = item[1], name = item[0];
        if (h.kind !== 'directory') continue;
        try {
          var rec = await fsReadJSON(h, 'record.json');
          rec._folder = name;
          mem.records[rec.id] = rec;
          mem.folders[rec.id] = name;
        } catch (e) { /* not an entry folder */ }
      }
    },

    folderName: function () { return backend.dir ? backend.dir.name : ''; },

    /* ---------- entries ---------- */
    listEntries: function () {
      if (backend.kind === 'fs') {
        return (async function () {
          var rows = [];
          Object.keys(mem.records).forEach(function (id) { rows.push(mem.records[id]); });
          return sortEntries(rows.map(function (r) {
            return {
              id: r.id, date: r.date, type: r.type, title: r.title, notes: r.notes || '',
              people: r.people || [], createdAt: r.createdAt || 0, updatedAt: r.updatedAt || 0,
              _folder: r._folder
            };
          }));
        })();
      }
      if (backend.kind === 'idb') {
        var t = backend.db.transaction('entries', 'readonly');
        return idbReq(t.objectStore('entries').getAll()).then(function (rows) { return sortEntries(rows || []); });
      }
      if (backend.kind === 'ls') return Promise.resolve(sortEntries(LS.read(LS.ENTRIES, [])));
      return Promise.resolve([]);
    },

    saveEntryWithPhotos: function (entry, photos, removed) {
      if (backend.kind === 'fs') {
        return fsWriteEntry(entry, photos).then(function () {
          store.fsBroken = false; store.lastFsError = '';
        }).catch(async function (err) {
          store.fsBroken = true;
          store.lastFsError = String((err && (err.message || err.name)) || 'error');
          try { await idbSaveEntry(entry, photos, removed); } catch (e2) { throw err; }
          return 'device';
        });
      }
      if (backend.kind === 'idb') {
        var db = backend.db;
        var t1 = db.transaction('entries', 'readwrite');
        return idbReq(t1.objectStore('entries').put(entry)).then(function () {
          var t2 = db.transaction('photos', 'readwrite');
          var st = t2.objectStore('photos');
          (removed || []).forEach(function (p) { st.delete(p.id); });
          photos.forEach(function (p, i) {
            st.put({
              id: p.id, entryId: entry.id, order: i, name: p.name || '', type: p.type || 'image/jpeg',
              data: p.data, thumb: p.thumb || p.data, width: p.width || 0, height: p.height || 0
            });
          });
          return new Promise(function (res, rej) { t2.oncomplete = res; t2.onerror = function () { rej(t2.error); }; });
        });
      }
      if (backend.kind === 'ls') {
        var rows = LS.read(LS.ENTRIES, []);
        var i = rows.findIndex(function (r) { return r.id === entry.id; });
        if (i >= 0) rows[i] = entry; else rows.push(entry);
        LS.write(LS.ENTRIES, rows);
        (removed || []).forEach(function (p) { localStorage.removeItem(LS.PHOTO + p.entryId + '.' + p.id); });
        photos.forEach(function (p, n) {
          LS.write(LS.PHOTO + entry.id + '.' + p.id, {
            id: p.id, entryId: entry.id, order: n, name: p.name || '', type: p.type || 'image/jpeg',
            data: p.data, thumb: p.thumb || p.data, width: p.width || 0, height: p.height || 0
          });
        });
        return Promise.resolve();
      }
      return Promise.reject(new Error('no storage'));
    },

    deleteEntry: function (id) {
      if (backend.kind === 'fs') {
        return (async function () {
          var name = mem.folders[id] || (mem.records[id] && mem.records[id]._folder);
          if (name) {
            var root = await fsEntriesDir(false);
            try { await root.removeEntry(name, { recursive: true }); } catch (e) {}
          }
          delete mem.records[id]; delete mem.folders[id];
        })();
      }
      if (backend.kind === 'idb') {
        var t = backend.db.transaction('entries', 'readwrite');
        return idbReq(t.objectStore('entries').delete(id));
      }
      if (backend.kind === 'ls') {
        LS.write(LS.ENTRIES, LS.read(LS.ENTRIES, []).filter(function (r) { return r.id !== id; }));
      }
      return Promise.resolve();
    },

    /* ---------- photos ---------- */
    listPhotos: function (entryId) {
      if (backend.kind === 'fs') {
        return (async function () {
          var rec = mem.records[entryId];
          if (!rec || !rec.photos) return [];
          var dir = await fsEntryDir(entryId, false);
          if (!dir) return [];
          var out = [];
          for (var i = 0; i < rec.photos.length; i++) {
            var p = rec.photos[i];
            var photo = {
              id: p.id, entryId: entryId, order: p.order || 0, name: p.name || '',
              type: p.type || 'image/jpeg', width: p.width || 0, height: p.height || 0,
              data: mem.blobs[p.id] || null, thumb: mem.blobs[p.id + ':t'] || null,
              _file: p.file, _thumbFile: p.thumb || p.file
            };
            if (!photo.thumb) {
              try {
                var tf = await dir.getFileHandle(photo._thumbFile);
                photo.thumb = await tf.getFile();
                mem.blobs[p.id + ':t'] = photo.thumb;
              } catch (e) {}
            }
            out.push(photo);
          }
          return out;
        })();
      }
      if (backend.kind === 'idb') {
        var t = backend.db.transaction('photos', 'readonly');
        var idx = t.objectStore('photos').index('entryId');
        return idbReq(idx.getAll(IDBKeyRange.only(entryId))).then(function (rows) {
          return (rows || []).sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
        });
      }
      if (backend.kind === 'ls') {
        var out = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf(LS.PHOTO + entryId + '.') === 0) {
            try { out.push(JSON.parse(localStorage.getItem(k))); } catch (e) {}
          }
        }
        return Promise.resolve(out.sort(function (a, b) { return (a.order || 0) - (b.order || 0); }));
      }
      return Promise.resolve([]);
    },

    /* read the full image for a photo (lazy, for the folder backend) */
    photoData: async function (photo) {
      if (photo.data) return photo.data;
      if (backend.kind !== 'fs') return null;
      if (mem.blobs[photo.id]) { photo.data = mem.blobs[photo.id]; return photo.data; }
      try {
        var dir = await fsEntryDir(photo.entryId, false);
        var fh = await dir.getFileHandle(photo._file);
        photo.data = await fh.getFile();
        mem.blobs[photo.id] = photo.data;
        return photo.data;
      } catch (e) { return null; }
    },

    allPhotos: function () { return []; },

    /* ---------- people roster ---------- */
    listPeople: function () {
      if (backend.kind === 'fs') {
        return (async function () {
          try {
            var f = await backend.dir.getFileHandle('people.json');
            var arr = JSON.parse(await (await f.getFile()).text());
            return (arr || []).map(function (n) { return { id: n, name: n }; })
              .sort(function (a, b) { return a.name.localeCompare(b.name, 'ar'); });
          } catch (e) { return []; }
        })();
      }
      if (backend.kind === 'idb') {
        var t = backend.db.transaction('people', 'readonly');
        return idbReq(t.objectStore('people').getAll()).then(function (rows) {
          return (rows || []).sort(function (a, b) { return (a.name || '').localeCompare(b.name || '', 'ar'); });
        });
      }
      if (backend.kind === 'ls') {
        return Promise.resolve(LS.read(LS.PEOPLE, []).sort(function (a, b) {
          return (a.name || '').localeCompare(b.name || '', 'ar');
        }));
      }
      return Promise.resolve([]);
    },

    savePerson: async function (person) {
      if (backend.kind === 'fs') {
        var list = await store.listPeople();
        if (!list.some(function (p) { return p.name === person.name; })) list.push({ id: person.name, name: person.name });
        await fsWrite(backend.dir, 'people.json', JSON.stringify(list.map(function (p) { return p.name; }), null, 2));
        return;
      }
      if (backend.kind === 'idb') {
        var t = backend.db.transaction('people', 'readwrite');
        return idbReq(t.objectStore('people').put(person));
      }
      if (backend.kind === 'ls') {
        var rows = LS.read(LS.PEOPLE, []);
        var i = rows.findIndex(function (r) { return r.id === person.id; });
        if (i >= 0) rows[i] = person; else rows.push(person);
        LS.write(LS.PEOPLE, rows);
      }
    },

    deletePerson: async function (id) {
      if (backend.kind === 'fs') {
        var list = await store.listPeople();
        await fsWrite(backend.dir, 'people.json', JSON.stringify(
          list.filter(function (p) { return p.id !== id; }).map(function (p) { return p.name; }), null, 2));
        return;
      }
      if (backend.kind === 'idb') {
        var t = backend.db.transaction('people', 'readwrite');
        return idbReq(t.objectStore('people').delete(id));
      }
      if (backend.kind === 'ls') {
        LS.write(LS.PEOPLE, LS.read(LS.PEOPLE, []).filter(function (r) { return r.id !== id; }));
      }
    }
  };

  /* ---- photo urls (blob -> object URL, dataURL as-is) ---- */
  var urlCache = new Map();

  function photoSrc(photo) {
    if (!photo) return '';
    if (typeof photo.data === 'string') return photo.data;
    if (photo.data instanceof Blob) {
      if (!urlCache.has(photo.id)) urlCache.set(photo.id, URL.createObjectURL(photo.data));
      return urlCache.get(photo.id);
    }
    return '';
  }

  function photoThumb(photo) {
    if (!photo) return '';
    if (typeof photo.thumb === 'string') return photo.thumb;
    if (photo.thumb instanceof Blob) {
      if (!urlCache.has(photo.id + ':t')) urlCache.set(photo.id + ':t', URL.createObjectURL(photo.thumb));
      return urlCache.get(photo.id + ':t');
    }
    return photoSrc(photo);
  }

  function releasePhotoUrls() {
    urlCache.forEach(function (u) { try { URL.revokeObjectURL(u); } catch (e) {} });
    urlCache.clear();
  }

  /* =========================================================
     Image processing: downscale + JPEG so storage stays small
     ========================================================= */
  var MAX_DIM = 2200;
  var THUMB_DIM = 420;

  function loadImage(file) {
    return new Promise(function (res, rej) {
      if (window.createImageBitmap) {
        createImageBitmap(file).then(function (bmp) {
          res({ width: bmp.width, height: bmp.height, draw: function (w, h) {
            var c = document.createElement('canvas');
            c.width = w; c.height = h;
            c.getContext('2d').drawImage(bmp, 0, 0, w, h);
            return c;
          }, done: function () { if (bmp.close) bmp.close(); } });
        }).catch(function () { fallback(); });
      } else { fallback(); }

      function fallback() {
        var url = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
          res({ width: img.naturalWidth, height: img.naturalHeight, draw: function (w, h) {
            var c = document.createElement('canvas');
            c.width = w; c.height = h;
            c.getContext('2d').drawImage(img, 0, 0, w, h);
            return c;
          }, done: function () { URL.revokeObjectURL(url); } });
        };
        img.onerror = function () { URL.revokeObjectURL(url); rej(new Error('image load failed')); };
        img.src = url;
      }
    });
  }

  function canvasToBlob(canvas, type, quality) {
    return new Promise(function (res) {
      if (canvas.toBlob) canvas.toBlob(function (b) { res(b); }, type, quality);
      else res(null);
    });
  }

  function fit(w, h, max) {
    var r = Math.min(1, max / Math.max(w, h));
    return { w: Math.max(1, Math.round(w * r)), h: Math.max(1, Math.round(h * r)) };
  }

  function processImage(file, asDataURL) {
    return loadImage(file).then(function (img) {
      var big = fit(img.width, img.height, MAX_DIM);
      var small = fit(img.width, img.height, THUMB_DIM);
      var bigCanvas = img.draw(big.w, big.h);
      var thumbCanvas = img.draw(small.w, small.h);
      img.done();
      if (asDataURL) {
        return {
          data: bigCanvas.toDataURL('image/jpeg', 0.86),
          thumb: thumbCanvas.toDataURL('image/jpeg', 0.7),
          width: big.w, height: big.h
        };
      }
      return Promise.all([
        canvasToBlob(bigCanvas, 'image/jpeg', 0.86),
        canvasToBlob(thumbCanvas, 'image/jpeg', 0.72)
      ]).then(function (blobs) {
        return { data: blobs[0], thumb: blobs[1] || blobs[0], width: big.w, height: big.h };
      });
    });
  }

  /* =========================================================
     App state
     ========================================================= */
  var state = {
    entries: [],
    people: [],
    photosByEntry: {},
    view: 'library',
    editingId: null,
    detailId: null,
    draftPhotos: [],       // [{tempId, photo:{...}, src}]
    draftPeople: [],       // names selected
    filters: { q: '', from: '', to: '' }
  };

  window.__archive = state; // for debugging only
  window.__archiveStore = store;

  /* =========================================================
     Arabic-aware text normalisation for search
     ========================================================= */
  function norm(s) {
    return String(s == null ? '' : s)
      .toLowerCase()
      .replace(/[\u064B-\u0652\u0670\u0640]/g, '')   // diacritics + tatweel
      .replace(/[أإآٱ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ة/g, 'ه')
      .replace(/[ؤئ]/g, 'ء')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function dateForms(iso) {
    var d = parseISO(iso);
    var out = [String(iso)];
    if (d) {
      var dd = d.getDate(), mm = d.getMonth() + 1, yy = d.getFullYear();
      out.push(dd + '/' + pad2(mm) + '/' + yy);
      out.push(pad2(dd) + '/' + pad2(mm) + '/' + yy);
      out.push(dd + '-' + pad2(mm) + '-' + yy);
      out.push(pad2(dd) + '-' + pad2(mm) + '-' + yy);
      out.push(dd + ' ' + AR_MONTHS[d.getMonth()]);
      out.push(dd + ' ' + AR_MONTHS[d.getMonth()] + ' ' + yy);
      out.push(AR_MONTHS[d.getMonth()] + ' ' + yy);
      out.push(AR_MONTHS[d.getMonth()]);
      out.push(AR_DAYS[d.getDay()]);
      out.push(String(yy));
      out.push(pad2(mm) + '/' + yy);
    }
    return out.map(norm);
  }

  function entryMatches(entry, q, from, to) {
    if (from && entry.date < from) return false;
    if (to && entry.date > to) return false;
    var needle = norm(q);
    if (!needle) return true;

    var hay = norm([
      entry.title || '',
      entry.notes || '',
      entry.type || '',
      (entry.people || []).join(' ')
    ].join(' '));
    var forms = dateForms(entry.date);
    var tokens = needle.split(' ').filter(Boolean);

    return tokens.every(function (t) {
      if (hay.indexOf(t) >= 0) return true;
      return forms.some(function (f) { return f.indexOf(t) >= 0; });
    });
  }

  /* =========================================================
     Navigation
     ========================================================= */
  var VIEWS = ['library', 'add', 'entry', 'people', 'backup', 'folder'];

  function switchView(name) {
    state.view = name;
    VIEWS.forEach(function (v) {
      var el = document.getElementById('view-' + v);
      if (el) el.classList.toggle('hidden', v !== name);
    });
    $$('.tab').forEach(function (t) {
      var target = t.getAttribute('data-nav');
      var active = target === name || (name === 'entry' && target === 'library');
      t.classList.toggle('active', active);
    });
    window.scrollTo(0, 0);
  }

  /* =========================================================
     Folder: the archive lives on disk
     ========================================================= */
  function folderExplain() {
    return 'هذا المجلد هو الأرشيف نفسه: كل عنصر محفوظ داخله كملف JSON مع صوره. ' +
      'لنقله إلى كمبيوتر آخر انسخ المجلد كما هو، ثم افتح التطبيق هناك واختر المجلد نفسه.';
  }

  function renderFolderState() {
    var el = $('#folder-state');
    if (!el) return;
    var k = store.kind, html = '';
    if (k === 'fs') {
      html = '<div class="folder-path"><span class="hint">المجلد الحالي</span>' +
        '<strong id="folder-name">' + esc(store.folderName() || 'مجلد الأرشيف') + '</strong></div>' +
        '<div class="hint" style="margin-top:8px">' + folderExplain() + '</div>';
    } else if (k === 'fs-pending') {
      html = '<div class="hint">مجلد الأرشيف محفوظ من قبل، ويحتاج إذنك مرة واحدة للوصول إليه.</div>';
    } else if (k === 'unset') {
      html = '<div class="hint">لم يتم اختيار مجلد بعد. اختر مجلدًا جديدًا أو مجلدًا فيه أرشيف سابق.</div>';
    } else {
      html = '<div class="hint">هذا المتصفح لا يسمح بالحفظ في مجلد، والبيانات محفوظة داخل المتصفح فقط. ' +
        'افتح التطبيق في Chrome أو Edge على ويندوز للحصول على مجلد الأرشيف، أو استخدم التصدير.</div>';
    }
    el.innerHTML = html;
    var pick = $('#pick-folder'), grant = $('#grant-folder'), fb = $('#folder-fallback');
    if (pick) {
      pick.classList.toggle('hidden', !store.supportsFolder());
      pick.textContent = (k === 'fs' || k === 'fs-pending') ? 'تغيير المجلد' : 'اختيار مجلد الأرشيف';
    }
    if (grant) grant.classList.toggle('hidden', k !== 'fs-pending');
    var dev = $('#folder-device');
    if (dev) dev.classList.toggle('hidden', !(k === 'unset' || k === 'fs-pending'));
    if (fb) fb.classList.toggle('hidden', !(k === 'idb' || k === 'ls' || k === 'none'));
  }

  function renderFolderBanner() {
    var host = $('#folder-banner');
    if (!host) return;
    var k = store.kind;
    if (k === 'fs-pending') {
      host.innerHTML = '<div class="card panel folder-callout"><h3>مجلد الأرشيف جاهز</h3>' +
        '<p>يحتاج Chrome إذنك مرة واحدة للوصول إلى مجلد الأرشيف على جهازك.</p>' +
        '<div class="actions"><button class="btn btn-primary" type="button" id="banner-grant">السماح بالوصول للمجلد</button></div></div>';
      var b = $('#banner-grant');
      if (b) b.addEventListener('click', doGrant);
      return;
    }
    if (k === 'unset') {
      host.innerHTML = '<div class="card panel folder-callout"><h3>اختر مجلد الأرشيف</h3>' +
        '<p>كل ما تحفظه يُكتب داخل مجلد على جهازك، وينتقل معه إلى أي كمبيوتر آخر.</p>' +
        '<div class="actions"><button class="btn btn-primary" type="button" id="banner-pick">اختيار مجلد الأرشيف</button></div></div>';
      var b2 = $('#banner-pick');
      if (b2) b2.addEventListener('click', doPickFolder);
      return;
    }
    if (k === 'fs' && store.fsBroken) {
      host.innerHTML = '<div class="card panel folder-callout warn"><h3>تعذّر الحفظ في مجلد الأرشيف</h3>' +
        '<p>تم حفظ العنصر على هذا الجهاز حتى لا يضيع. أعد توصيل المجلد ثم اضغط «إعادة الاتصال بالمجلد» لنسخه إليه.</p>' +
        '<div class="actions"><button class="btn btn-primary" type="button" id="banner-grant">إعادة الاتصال بالمجلد</button>' +
        '<button class="btn" type="button" id="banner-device">متابعة على هذا الجهاز</button></div></div>';
      var bg = $('#banner-grant'), bd = $('#banner-device');
      if (bg) bg.addEventListener('click', doGrant);
      if (bd) bd.addEventListener('click', function () {
        store.useDeviceStorage().then(afterFolderChange).then(function () {
          toast('الأرشيف الآن على هذا الجهاز');
        });
      });
      return;
    }
    host.innerHTML = '';
  }

  function afterFolderChange() {
    return refresh().then(function () {
      renderFolderBanner(); renderFolderState();
      renderLibrary(); renderPeopleView(); renderBackupStats();
    });
  }

  function doPickFolder() {
    return store.chooseFolder().then(function () {
      store.fsBroken = false;
      return flushPendingToFolder();
    }).then(afterFolderChange).then(function () {
      toast('تم اختيار مجلد الأرشيف');
      switchView('library');
    }).catch(function (e) {
      var aborted = e && (e.name === 'AbortError' || e.name === 'NotAllowedError');
      return store.useDeviceStorage().then(afterFolderChange).then(function () {
        switchView('library');
        toast(aborted
          ? 'لم يتم اختيار مجلد، والأرشيف محفوظ على هذا الجهاز. يمكنك اختيار مجلد لاحقًا من تبويب المجلد.'
          : 'تعذّر استخدام المجلد، والأرشيف محفوظ على هذا الجهاز. يمكنك المحاولة لاحقًا من تبويب المجلد.');
      });
    });
  }

  function doGrant() {
    return store.reattach().then(function () { store.fsBroken = false; return flushPendingToFolder(); }).then(afterFolderChange).then(function () {
      toast('تم السماح بالوصول للمجلد');
    }).catch(function () {
      toast('لم يتم السماح بالوصول للمجلد');
    });
  }

  /* =========================================================
     Refresh + library render
     ========================================================= */
  function refresh() {
    if (store.kind === 'unset' || store.kind === 'fs-pending' || store.kind === 'none') {
      state.entries = []; state.people = []; state.photosByEntry = {};
      return Promise.resolve();
    }
    return store.listEntries().then(function (entries) {
      state.entries = entries;
      return store.listPeople();
    }).then(function (people) {
      state.people = people;
      return Promise.all(state.entries.map(function (e) {
        return store.listPhotos(e.id).then(function (photos) { state.photosByEntry[e.id] = photos; });
      }));
    });
  }

  function entryThumbHTML(entry) {
    var photos = state.photosByEntry[entry.id] || [];
    if (photos.length) {
      return '<div class="entry-thumb"><img alt="" src="' + esc(photoThumb(photos[0])) + '"></div>';
    }
    return '<div class="entry-thumb">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M10 12h5"/><path d="M10 16h3"/></svg></div>';
  }

  function entryRowHTML(entry) {
    var photos = state.photosByEntry[entry.id] || [];
    var people = (entry.people || []).join('، ');
    return '<button class="entry" type="button" data-open="' + esc(entry.id) + '">' +
      entryThumbHTML(entry) +
      '<div class="entry-body">' +
        '<div class="entry-title">' + esc(entry.title || 'بدون عنوان') + '</div>' +
        '<div class="entry-meta">' +
          '<span class="badge type-' + esc(entry.type || 'أخرى') + '">' + esc(entry.type || 'أخرى') + '</span>' +
          (people ? '<span class="entry-people">' + esc(people) + '</span>' : '') +
        '</div>' +
      '</div>' +
      '<div class="entry-side">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
        '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-6 6"/></svg>' +
        photos.length + ' صورة</div>' +
      '</button>';
  }

  function renderLibrary() {
    var list = $('#lib-list');
    var f = state.filters;
    var found = state.entries.filter(function (e) { return entryMatches(e, f.q, f.from, f.to); });

    var countEl = $('#lib-count');
    if (countEl) {
      countEl.textContent = state.entries.length
        ? (found.length === state.entries.length
            ? state.entries.length + ' عنصر'
            : found.length + ' من ' + state.entries.length + ' عنصر')
        : '';
    }

    if (!state.entries.length) {
      list.innerHTML =
        '<div class="empty">' +
        '<div class="ill"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="M10 12h5"/><path d="M10 16h3"/></svg></div>' +
        '<h3>الأرشيف فاضي</h3>' +
        '<p>ابدأ بصورة تقرير أو فاكس. تُحفظ الصورة على هذا الجهاز وتظل موجودة بدون إنترنت.</p>' +
        '<button class="btn btn-primary" type="button" data-goto="add">إضافة أول عنصر</button>' +
        '</div>';
      return;
    }

    if (!found.length) {
      list.innerHTML =
        '<div class="empty">' +
        '<div class="ill"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">' +
        '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg></div>' +
        '<h3>لا نتائج</h3>' +
        '<p>جرّب اسمًا آخر، أو كلمة من العنوان، أو تاريخًا مختلفًا.</p>' +
        '<button class="btn" type="button" id="clear-filters-2">مسح البحث</button>' +
        '</div>';
      var cf = $('#clear-filters-2');
      if (cf) cf.addEventListener('click', clearFilters);
      return;
    }

    // group by date (already sorted newest first)
    var groups = [];
    var byDate = {};
    found.forEach(function (e) {
      if (!byDate[e.date]) { byDate[e.date] = []; groups.push(e.date); }
      byDate[e.date].push(e);
    });

    var html = '';
    groups.forEach(function (date) {
      var items = byDate[date];
      html += '<div class="daygroup">' +
        '<div class="dayhead"><h3>' + esc(longDate(date)) + '</h3><span class="rule"></span>' +
        '<span class="n">' + items.length + '</span></div>' +
        '<div class="entries">' + items.map(entryRowHTML).join('') + '</div></div>';
    });
    list.innerHTML = html;
  }

  function clearFilters() {
    state.filters = { q: '', from: '', to: '' };
    $('#q').value = '';
    $('#from').value = '';
    $('#to').value = '';
    renderLibrary();
  }

  /* =========================================================
     Detail view
     ========================================================= */
  function openEntry(id) {
    state.detailId = id;
    var entry = state.entries.find(function (e) { return e.id === id; });
    if (!entry) { switchView('library'); return; }

    $('#d-title').textContent = entry.title || 'بدون عنوان';
    var sub = [];
    sub.push('<span>' + esc(longDate(entry.date)) + '</span>');
    sub.push('<span class="badge type-' + esc(entry.type || 'أخرى') + '">' + esc(entry.type || 'أخرى') + '</span>');
    $('#d-sub').innerHTML = sub.join('');

    var photos = state.photosByEntry[id] || [];
    var meta = '';
    meta += '<dt>التاريخ</dt><dd>' + esc(shortDate(entry.date)) + '</dd>';
    meta += '<dt>النوع</dt><dd>' + esc(entry.type || 'أخرى') + '</dd>';
    meta += '<dt>الأشخاص</dt><dd>' + ((entry.people && entry.people.length)
      ? '<span class="people-tags">' + entry.people.map(function (p) { return '<span class="ptag">' + esc(p) + '</span>'; }).join('') + '</span>'
      : '<span class="hint">لم يُذكر أحد</span>') + '</dd>';
    if (entry.notes) meta += '<dt>ملاحظات</dt><dd>' + esc(entry.notes) + '</dd>';
    meta += '<dt>الصور</dt><dd>' + photos.length + '</dd>';
    $('#d-meta').innerHTML = meta;

    var host = $('#d-photos');
    if (!photos.length) {
      host.innerHTML = '<div class="empty"><h3>لا توجد صور محفوظة لهذا العنصر</h3></div>';
    } else {
      host.innerHTML = photos.map(function (p, i) {
        return '<div class="photo-card">' +
          '<img alt="صورة ' + (i + 1) + '" src="' + esc(photoSrc(p)) + '" data-zoom="' + i + '">' +
          '<div class="photo-bar"><span>صورة ' + (i + 1) + ' من ' + photos.length + '</span>' +
          '<span class="spacer"></span><span>اضغط على الصورة للتكبير</span></div>' +
          '</div>';
      }).join('');
      photos.forEach(function (p, i) {
        if (photoSrc(p)) return;
        store.photoData(p).then(function () {
          var img = host.querySelector('img[data-zoom="' + i + '"]');
          if (img && photoSrc(p)) img.src = photoSrc(p);
        });
      });
    }
    switchView('entry');
  }

  /* =========================================================
     Lightbox with zoom + pan
     ========================================================= */
  function openLightbox(photos, index) {
    var host = $('#lightbox-host');
    var i = index || 0;
    var scale = 1, tx = 0, ty = 0;

    function paint() {
      var img = $('#lb-img');
      if (img) img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
      var lbl = $('#lb-label');
      if (lbl) lbl.textContent = (i + 1) + ' / ' + photos.length;
    }

    function render() {
      host.innerHTML =
        '<div class="lightbox">' +
        '<div class="lb-stage" id="lb-stage"><img id="lb-img" alt="" src="' + esc(photoSrc(photos[i])) + '"></div>' +
        '<div class="lb-bar">' +
        '<button class="lb-btn" type="button" data-lb="prev" ' + (photos.length < 2 ? 'disabled' : '') + '>السابق</button>' +
        '<button class="lb-btn" type="button" data-lb="out">−</button>' +
        '<span class="lb-label" id="lb-label"></span>' +
        '<button class="lb-btn" type="button" data-lb="in">+</button>' +
        '<button class="lb-btn" type="button" data-lb="reset">ملء الشاشة</button>' +
        '<button class="lb-btn" type="button" data-lb="next" ' + (photos.length < 2 ? 'disabled' : '') + '>التالي</button>' +
        '<button class="lb-btn" type="button" data-lb="close">إغلاق</button>' +
        '</div></div>';

      var stage = $('#lb-stage');
      stage.addEventListener('wheel', function (e) {
        e.preventDefault();
        scale = Math.min(6, Math.max(0.4, scale * (e.deltaY < 0 ? 1.12 : 0.9)));
        paint();
      }, { passive: false });

      var dragging = false, sx = 0, sy = 0;
      stage.addEventListener('pointerdown', function (e) {
        dragging = true; sx = e.clientX - tx; sy = e.clientY - ty;
        stage.classList.add('dragging');
        stage.setPointerCapture(e.pointerId);
      });
      stage.addEventListener('pointermove', function (e) {
        if (!dragging) return;
        tx = e.clientX - sx; ty = e.clientY - sy;
        paint();
      });
      stage.addEventListener('pointerup', function () {
        dragging = false; stage.classList.remove('dragging');
      });

      host.querySelectorAll('[data-lb]').forEach(function (b) {
        b.addEventListener('click', function () {
          var act = b.getAttribute('data-lb');
          if (act === 'close') { closeLightbox(); return; }
          if (act === 'in') scale = Math.min(6, scale * 1.3);
          if (act === 'out') scale = Math.max(0.4, scale / 1.3);
          if (act === 'reset') { scale = 1; tx = 0; ty = 0; }
          if (act === 'next') { i = (i + 1) % photos.length; scale = 1; tx = 0; ty = 0; render(); return; }
          if (act === 'prev') { i = (i - 1 + photos.length) % photos.length; scale = 1; tx = 0; ty = 0; render(); return; }
          paint();
        });
      });
      paint();
    }

    render();
    document.addEventListener('keydown', onKey);
    function onKey(e) {
      if (e.key === 'Escape') closeLightbox();
      if (e.key === 'ArrowLeft' && photos.length > 1) { i = (i + 1) % photos.length; scale = 1; tx = 0; ty = 0; render(); }
      if (e.key === 'ArrowRight' && photos.length > 1) { i = (i - 1 + photos.length) % photos.length; scale = 1; tx = 0; ty = 0; render(); }
    }
    function closeLightbox() {
      document.removeEventListener('keydown', onKey);
      host.innerHTML = '';
    }
    host.__close = closeLightbox;
  }

  function closeLightbox() {
    var host = $('#lightbox-host');
    if (host && host.__close) host.__close();
    else if (host) host.innerHTML = '';
  }

  /* =========================================================
     Add / edit form
     ========================================================= */
  function defaultTitle(type, date) {
    return (type || 'عنصر') + ' — ' + shortDate(date);
  }

  function resetForm() {
    state.editingId = null;
    state.draftPhotos = [];
    state.draftPeople = [];
    state.removedPhotos = [];
    $('#entry-form').reset();
    $('#f-date').value = todayISO();
    $('#f-type').value = 'تقرير';
    $('#f-title').value = '';
    $('#f-notes').value = '';
    $('#new-person').value = '';
    $('#form-error').textContent = '';
    $('#form-title').textContent = 'إضافة عنصر جديد';
    renderFormThumbs();
    renderPeopleChips();
  }

  function startAdd() {
    resetForm();
    switchView('add');
    setTimeout(function () { $('#f-title').focus(); }, 60);
  }

  function startEdit(id) {
    var entry = state.entries.find(function (e) { return e.id === id; });
    if (!entry) return;
    resetForm();
    state.editingId = id;
    $('#form-title').textContent = 'تعديل العنصر';
    $('#f-date').value = entry.date || todayISO();
    $('#f-type').value = entry.type || 'تقرير';
    $('#f-title').value = entry.title || '';
    $('#f-notes').value = entry.notes || '';
    state.draftPeople = (entry.people || []).slice();
    var photos = state.photosByEntry[id] || [];
    state.draftPhotos = photos.map(function (p) {
      return { key: p.id, photo: p, existing: true };
    });
    renderFormThumbs();
    renderPeopleChips();
    switchView('add');
  }

  function renderFormThumbs() {
    var host = $('#form-thumbs');
    var empty = $('#dz-empty');
    var dz = $('#dropzone');
    if (!state.draftPhotos.length) {
      host.innerHTML = '';
      if (empty) empty.classList.remove('hidden');
      if (dz) dz.classList.remove('has-photos');
      return;
    }
    if (empty) empty.classList.add('hidden');
    if (dz) dz.classList.add('has-photos');
    host.innerHTML = state.draftPhotos.map(function (d, i) {
      var src = d.existing ? photoThumb(d.photo) : d.thumbSrc;
      return '<div class="thumb">' +
        '<img alt="" src="' + esc(src) + '">' +
        '<button class="thumb-remove" type="button" data-remove-photo="' + i + '" aria-label="إزالة الصورة">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
        '</button></div>';
    }).join('');
  }

  function renderPeopleChips() {
    var host = $('#people-chips');
    if (!host) return;
    var names = state.people.map(function (p) { return p.name; });
    // keep any selected name that is no longer in the roster visible
    state.draftPeople.forEach(function (n) {
      if (names.indexOf(n) === -1) names.push(n);
    });
    if (!names.length) {
      host.innerHTML = '<span class="hint">القائمة فاضية — اكتب اسمًا في الأسفل لإضافته.</span>';
      return;
    }
    host.innerHTML = names.map(function (n) {
      var on = state.draftPeople.indexOf(n) >= 0;
      return '<button type="button" class="chip' + (on ? ' on' : '') + '" data-person="' + esc(n) + '">' + esc(n) + '</button>';
    }).join('');
  }

  function addPhotoFiles(files) {
    var list = Array.prototype.slice.call(files || []).filter(function (f) {
      return f && /^image\//.test(f.type || '');
    });
    if (!list.length) return;
    var asDataURL = store.kind === 'ls';
    var chain = Promise.resolve();
    var added = 0;
    list.forEach(function (file) {
      chain = chain.then(function () {
        return processImage(file, asDataURL).then(function (res) {
          var id = uid();
          state.draftPhotos.push({
            key: id,
            existing: false,
            thumbSrc: (typeof res.thumb === 'string') ? res.thumb : URL.createObjectURL(res.thumb),
            photo: {
              id: id,
              entryId: state.editingId || null,
              name: file.name || '',
              type: 'image/jpeg',
              data: res.data,
              thumb: res.thumb,
              width: res.width,
              height: res.height
            }
          });
          added++;
          renderFormThumbs();
        }).catch(function () {
          toast('تعذّر قراءة صورة واحدة');
        });
      });
    });
    return chain.then(function () {
      if (added) $('#form-error').textContent = '';
      return added;
    });
  }

  function saveForm() {
    var errEl = $('#form-error');
    errEl.textContent = '';

    var date = $('#f-date').value || todayISO();
    var type = $('#f-type').value || 'تقرير';
    var title = $('#f-title').value.trim();
    var notes = $('#f-notes').value.trim();
    var people = state.draftPeople.slice();

    if (!state.draftPhotos.length) {
      errEl.textContent = 'أضف صورة واحدة على الأقل.';
      return Promise.resolve();
    }

    var now = Date.now();
    var id = state.editingId || uid();
    var existing = state.entries.find(function (e) { return e.id === id; });
    var entry = {
      id: id,
      date: date,
      type: type,
      title: title || defaultTitle(type, date),
      notes: notes,
      people: people,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now
    };

    var removed = (state.removedPhotos || []).slice();
    state.removedPhotos = [];
    var photoList = state.draftPhotos.map(function (d) { return d.photo; });

    return store.saveEntryWithPhotos(entry, photoList, removed).then(function () {
    }).then(function () {
      toast(store.fsBroken ? 'تم الحفظ على هذا الجهاز (تعذّر الوصول للمجلد)' : (existing ? 'تم تحديث العنصر' : 'تم حفظ العنصر'));
      if (store.fsBroken) renderFolderBanner();
      state.editingId = null;
      state.draftPhotos = [];
      state.draftPeople = [];
      return refresh();
    }).then(function () {
      openEntry(id);
    }).catch(function (e) {
      errEl.textContent = 'تعذّر الحفظ: ' + (e && e.message ? e.message : 'خطأ في التخزين');
    });
  }

  /* =========================================================
     People view
     ========================================================= */
  function renderPeopleView() {
    var host = $('#people-list');
    var countEl = $('#people-count');
    if (countEl) countEl.textContent = state.people.length ? state.people.length + ' اسم' : '';

    if (!state.people.length) {
      host.innerHTML = '<div class="hint" style="padding:8px 2px">لا توجد أسماء بعد.</div>';
      return;
    }
    host.innerHTML = state.people.map(function (p) {
      var uses = state.entries.filter(function (e) {
        return (e.people || []).indexOf(p.name) >= 0;
      }).length;
      return '<div class="person-row">' +
        '<span class="name">' + esc(p.name) + '</span>' +
        '<span class="uses">' + (uses ? 'في ' + uses + ' عنصر' : 'لم يُستخدم بعد') + '</span>' +
        '<button class="btn btn-sm btn-ghost" type="button" data-del-person="' + esc(p.id) + '">حذف</button>' +
        '</div>';
    }).join('');
  }

  function addPersonFromInput(inputSel) {
    var input = $(inputSel);
    var name = (input.value || '').trim().replace(/\s+/g, ' ');
    if (!name) return Promise.resolve(null);
    var exists = state.people.some(function (p) { return norm(p.name) === norm(name); });
    if (exists) {
      input.value = '';
      toast('الاسم موجود بالفعل');
      return Promise.resolve(state.people.filter(function (p) { return norm(p.name) === norm(name); })[0]);
    }
    var person = { id: uid(), name: name, createdAt: Date.now() };
    return store.savePerson(person).then(function () {
      return refresh();
    }).then(function () {
      input.value = '';
      return person;
    });
  }

  /* =========================================================
     Backup: export / import
     ========================================================= */
  function blobToDataURL(blob) {
    if (typeof blob === 'string') return Promise.resolve(blob);
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(fr.result); };
      fr.onerror = function () { rej(fr.error); };
      fr.readAsDataURL(blob);
    });
  }

  function dataURLToBlob(dataURL) {
    var parts = String(dataURL).split(',');
    var mimeMatch = /data:([^;]+);/.exec(parts[0]);
    var mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    var bin = atob(parts[1] || '');
    var len = bin.length;
    var buf = new Uint8Array(len);
    for (var i = 0; i < len; i++) buf[i] = bin.charCodeAt(i);
    return new Blob([buf], { type: mime });
  }

  function buildExport() {
    var photos = [];
    var chain = Promise.resolve();
    state.entries.forEach(function (entry) {
      (state.photosByEntry[entry.id] || []).forEach(function (p) {
        chain = chain.then(function () {
          return Promise.resolve(store.photoData(p)).then(function (full) {
            return Promise.all([blobToDataURL(full), blobToDataURL(p.thumb || full)]);
          }).then(function (urls) {
            photos.push({
              id: p.id, entryId: entry.id, order: p.order || 0,
              name: p.name || '', type: p.type || 'image/jpeg',
              width: p.width || 0, height: p.height || 0,
              data: urls[0], thumb: urls[1]
            });
          });
        });
      });
    });
    return chain.then(function () {
      return {
        app: 'work-archive',
        version: 1,
        exportedAt: new Date().toISOString(),
        people: state.people.map(function (p) { return p.name; }),
        entries: state.entries.map(function (e) {
          return {
            id: e.id, date: e.date, type: e.type, title: e.title,
            notes: e.notes || '', people: e.people || [],
            createdAt: e.createdAt || 0, updatedAt: e.updatedAt || 0
          };
        }),
        photos: photos
      };
    });
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function doExport() {
    var btn = $('#export-btn');
    btn.disabled = true;
    toast('جارٍ تجهيز الملف…');
    return buildExport().then(function (data) {
      var json = JSON.stringify(data);
      var blob = new Blob([json], { type: 'application/json' });
      var d = new Date();
      var name = 'work-archive-' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '.json';
      downloadBlob(blob, name);
      toast('تم تصدير النسخة (' + state.entries.length + ' عنصر)');
    }).catch(function () {
      toast('تعذّر التصدير');
    }).then(function () {
      btn.disabled = false;
    });
  }

  function doImport(file) {
    return file.text().then(function (txt) {
      var data;
      try { data = JSON.parse(txt); } catch (e) { throw new Error('الملف ليس نسخة احتياطية صحيحة'); }
      if (!data || data.app !== 'work-archive' || !Array.isArray(data.entries)) {
        throw new Error('الملف ليس نسخة احتياطية صحيحة');
      }
      var existingIds = {};
      state.entries.forEach(function (e) { existingIds[e.id] = true; });

      var peopleNames = {};
      state.people.forEach(function (p) { peopleNames[norm(p.name)] = true; });

      var chain = Promise.resolve();
      var addedEntries = 0, addedPhotos = 0;

      (data.people || []).forEach(function (name) {
        if (!name || peopleNames[norm(name)]) return;
        peopleNames[norm(name)] = true;
        chain = chain.then(function () {
          return store.savePerson({ id: uid(), name: String(name), createdAt: Date.now() });
        });
      });

      var photosByEntry = {};
      (data.photos || []).forEach(function (p) {
        if (!p || !p.id || !p.data) return;
        var payload = {
          id: p.id, entryId: p.entryId, order: p.order || 0, name: p.name || '',
          type: p.type || 'image/jpeg', width: p.width || 0, height: p.height || 0
        };
        if (store.kind === 'ls') {
          payload.data = p.data;
          payload.thumb = p.thumb || p.data;
        } else {
          payload.data = dataURLToBlob(p.data);
          payload.thumb = p.thumb ? dataURLToBlob(p.thumb) : payload.data;
        }
        (photosByEntry[p.entryId] = photosByEntry[p.entryId] || []).push(payload);
      });

      data.entries.forEach(function (e) {
        if (!e || !e.id || existingIds[e.id]) return;
        existingIds[e.id] = true;
        addedEntries++;
        var entry = {
          id: e.id,
          date: e.date || todayISO(),
          type: e.type || 'تقرير',
          title: e.title || '',
          notes: e.notes || '',
          people: Array.isArray(e.people) ? e.people : [],
          createdAt: e.createdAt || Date.now(),
          updatedAt: e.updatedAt || Date.now()
        };
        var pics = (photosByEntry[e.id] || []).sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
        addedPhotos += pics.length;
        chain = chain.then(function () { return store.saveEntryWithPhotos(entry, pics, []); });
      });

      return chain.then(function () {
        return refresh();
      }).then(function () {
        renderLibrary();
        renderPeopleView();
        renderBackupStats();
        toast(addedEntries
          ? 'تم استيراد ' + addedEntries + ' عنصر'
          : 'لا عناصر جديدة في الملف (الكل موجود)');
      });
    }).catch(function (e) {
      toast(e && e.message ? e.message : 'تعذّر الاستيراد');
    });
  }

  function renderBackupStats() {
    var photos = 0;
    Object.keys(state.photosByEntry).forEach(function (k) { photos += state.photosByEntry[k].length; });
    $('#stat-entries').textContent = state.entries.length;
    $('#stat-photos').textContent = photos;
    $('#stat-people').textContent = state.people.length;

    var setSize = function (bytes) { $('#stat-size').textContent = humanSize(bytes); };
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (est) { setSize(est.usage || 0); }).catch(function () { setSize(0); });
    } else if (store.kind === 'ls') {
      var bytes = 0;
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('wa.') === 0) bytes += (localStorage.getItem(k) || '').length * 2;
      }
      setSize(bytes);
    } else { setSize(0); }
  }

  /* =========================================================
     Print
     ========================================================= */
  function printEntry(id) {
    var entry = state.entries.find(function (e) { return e.id === id; });
    if (!entry) return;
    var photos = state.photosByEntry[id] || [];
    Promise.all(photos.map(function (p) { return store.photoData(p); })).then(function () {
      buildPrint(entry, photos);
    });
  }

  function buildPrint(entry, photos) {
    var root = $('#print-root');

    var peopleLine = (entry.people && entry.people.length) ? entry.people.join('، ') : '—';
    root.innerHTML =
      '<div class="pr-head">' +
        '<div class="pr-title">' + esc(entry.title || 'بدون عنوان') + '</div>' +
        '<div class="pr-sub">' + esc(longDate(entry.date)) + ' — ' + esc(entry.type || 'أخرى') + '</div>' +
      '</div>' +
      '<div class="pr-meta">' +
        '<div><strong>الأشخاص:</strong> ' + esc(peopleLine) + '</div>' +
        (entry.notes ? '<div><strong>ملاحظات:</strong> ' + esc(entry.notes) + '</div>' : '') +
        '<div><strong>عدد الصور:</strong> ' + photos.length + '</div>' +
      '</div>' +
      photos.map(function (p, i) {
        return '<div class="pr-photo"><img alt="" src="' + esc(photoSrc(p)) + '">' +
          '<div class="cap">صورة ' + (i + 1) + ' من ' + photos.length + '</div></div>';
      }).join('') +
      '<div class="pr-foot">أرشيف العمل — ' + esc(shortDate(entry.date)) + '</div>';

    var imgs = $$('#print-root img');
    var waits = imgs.map(function (img) {
      if (img.complete) return Promise.resolve();
      return new Promise(function (res) {
        img.onload = res; img.onerror = res;
      });
    });
    Promise.all(waits).then(function () {
      setTimeout(function () { window.print(); }, 120);
    });
  }

  /* =========================================================
     Delete entry
     ========================================================= */
  function deleteEntryFlow(id) {
    var entry = state.entries.find(function (e) { return e.id === id; });
    if (!entry) return Promise.resolve();
    return confirmDialog(
      'حذف العنصر؟',
      'سيتم حذف "' + (entry.title || 'بدون عنوان') + '" وصوره نهائيًا. لا يمكن التراجع.',
      'حذف',
      true
    ).then(function (ok) {
      if (!ok) return;
      var photos = state.photosByEntry[id] || [];
      var chain = Promise.resolve();
      photos.forEach(function (p) { chain = chain.then(function () { return store.deletePhoto(p); }); });
      return chain.then(function () { return store.deleteEntry(id); })
        .then(function () { return refresh(); })
        .then(function () {
          delete state.photosByEntry[id];
          toast('تم حذف العنصر');
          switchView('library');
          renderLibrary();
        });
    });
  }

  /* =========================================================
     Event wiring
     ========================================================= */
  function wireEvents() {
    // nav
    $$('.tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        var target = tab.getAttribute('data-nav');
        if (target === 'add') { startAdd(); return; }
        if (target === 'library') { renderLibrary(); switchView('library'); return; }
        if (target === 'people') { renderPeopleView(); switchView('people'); return; }
        if (target === 'backup') { renderBackupStats(); switchView('backup'); return; }
        if (target === 'folder') { renderFolderState(); switchView('folder'); return; }
      });
    });

    // library: search + filters
    var debounce;
    $('#q').addEventListener('input', function (e) {
      clearTimeout(debounce);
      var v = e.target.value;
      debounce = setTimeout(function () {
        state.filters.q = v;
        renderLibrary();
      }, 140);
    });
    $('#from').addEventListener('change', function (e) { state.filters.from = e.target.value; renderLibrary(); });
    $('#to').addEventListener('change', function (e) { state.filters.to = e.target.value; renderLibrary(); });
    $('#clear-filters').addEventListener('click', clearFilters);

    // library: open entry / goto add
    $('#lib-list').addEventListener('click', function (e) {
      var open = e.target.closest('[data-open]');
      if (open) { openEntry(open.getAttribute('data-open')); return; }
      var goto = e.target.closest('[data-goto]');
      if (goto && goto.getAttribute('data-goto') === 'add') startAdd();
    });

    // form: photos
    $('#pick-files').addEventListener('click', function () { $('#file-input').click(); });
    $('#pick-camera').addEventListener('click', function () { $('#camera-input').click(); });
    $('#file-input').addEventListener('change', function (e) {
      addPhotoFiles(e.target.files).then(function () { e.target.value = ''; });
    });
    $('#camera-input').addEventListener('change', function (e) {
      addPhotoFiles(e.target.files).then(function () { e.target.value = ''; });
    });

    var dz = $('#dropzone');
    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.add('dragover'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); dz.classList.remove('dragover'); });
    });
    dz.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files) addPhotoFiles(e.dataTransfer.files);
    });

    $('#form-thumbs').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-remove-photo]');
      if (!btn) return;
      var i = Number(btn.getAttribute('data-remove-photo'));
      var d = state.draftPhotos[i];
      if (!d) return;
      if (d.existing) {
        state.removedPhotos = state.removedPhotos || [];
        state.removedPhotos.push(d.photo);
      }
      state.draftPhotos.splice(i, 1);
      renderFormThumbs();
    });

    // form: people chips
    $('#people-chips').addEventListener('click', function (e) {
      var chip = e.target.closest('[data-person]');
      if (!chip) return;
      var name = chip.getAttribute('data-person');
      var i = state.draftPeople.indexOf(name);
      if (i >= 0) state.draftPeople.splice(i, 1);
      else state.draftPeople.push(name);
      renderPeopleChips();
    });

    $('#add-person-btn').addEventListener('click', function () {
      addPersonFromInput('#new-person').then(function (p) {
        if (p && state.draftPeople.indexOf(p.name) === -1) state.draftPeople.push(p.name);
        renderPeopleChips();
      });
    });
    $('#new-person').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('#add-person-btn').click();
      }
    });

    // form: submit / cancel
    $('#entry-form').addEventListener('submit', function (e) {
      e.preventDefault();
      saveForm();
    });
    $('#cancel-btn').addEventListener('click', function () {
      if (state.editingId) {
        var id = state.editingId;
        state.editingId = null;
        state.draftPhotos = [];
        state.draftPeople = [];
        openEntry(id);
      } else {
        renderLibrary();
        switchView('library');
      }
    });

    // detail actions
    $('#back-btn').addEventListener('click', function () { renderLibrary(); switchView('library'); });
    $('#print-btn').addEventListener('click', function () { printEntry(state.detailId); });
    $('#edit-btn').addEventListener('click', function () { startEdit(state.detailId); });
    $('#delete-btn').addEventListener('click', function () { deleteEntryFlow(state.detailId); });

    $('#d-photos').addEventListener('click', function (e) {
      var img = e.target.closest('[data-zoom]');
      if (!img) return;
      var idx = Number(img.getAttribute('data-zoom'));
      openLightbox(state.photosByEntry[state.detailId] || [], idx);
    });

    // people view
    $('#person-add').addEventListener('click', function () {
      addPersonFromInput('#person-name').then(function () { renderPeopleView(); });
    });
    $('#person-name').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); $('#person-add').click(); }
    });
    $('#people-list').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-del-person]');
      if (!btn) return;
      var pid = btn.getAttribute('data-del-person');
      var person = state.people.find(function (p) { return p.id === pid; });
      if (!person) return;
      confirmDialog('حذف الاسم من القائمة؟',
        'سيُحذف "' + person.name + '" من قائمة الأسماء. العناصر المحفوظة لن تتأثر.',
        'حذف', true).then(function (ok) {
        if (!ok) return;
        store.deletePerson(pid).then(function () {
          return refresh();
        }).then(function () {
          renderPeopleView();
          renderPeopleChips();
          toast('تم حذف الاسم من القائمة');
        });
      });
    });

    // folder
    if ($('#pick-folder')) $('#pick-folder').addEventListener('click', doPickFolder);
    if ($('#grant-folder')) $('#grant-folder').addEventListener('click', doGrant);
    if ($('#folder-device')) $('#folder-device').addEventListener('click', function () {
      store.useDeviceStorage().then(afterFolderChange).then(function () {
        switchView('library');
        toast('الأرشيف محفوظ على هذا الجهاز');
      });
    });

    // backup
    $('#export-btn').addEventListener('click', doExport);
    $('#import-btn').addEventListener('click', function () { $('#import-file').click(); });
    $('#import-file').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      confirmDialog('استيراد نسخة؟',
        'ستُضاف العناصر الموجودة في الملف إلى الأرشيف الحالي. العناصر الموجودة لن تُحذف.',
        'استيراد').then(function (ok) {
        if (!ok) return;
        doImport(f);
      });
    });

    // keyboard: escape closes lightbox / modal
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeLightbox();
        var mh = $('#modal-host');
        if (mh && mh.innerHTML) mh.innerHTML = '';
      }
    });
  }

  /* =========================================================
     Boot
     ========================================================= */
  function boot() {
    store.init().then(function () {
      if (store.kind === 'none') {
        document.getElementById('lib-list').innerHTML =
          '<div class="empty"><h3>التخزين غير متاح</h3>' +
          '<p>هذا المتصفح لا يسمح بحفظ البيانات لهذه الصفحة. افتح التطبيق من الرابط المنصّب، أو استخدم Chrome أو Edge.</p></div>';
        return;
      }
      return refresh().then(function () {
        wireEvents();
        renderFolderBanner();
        renderFolderState();
        renderLibrary();
        renderPeopleView();
        renderBackupStats();
        switchView((store.kind === 'unset' || store.kind === 'fs-pending') ? 'folder' : 'library');
      });
    }).catch(function (e) {
      toast('تعذّر تشغيل الأرشيف');
      console.error(e);
    });

    // service worker (only when served over http/https)
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.protocol === 'http:')) {
      window.addEventListener('load', function () {
        navigator.serviceWorker.register('sw.js').catch(function () {});
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
