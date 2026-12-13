/**
 * 끝내지 못한 업로드의 원본 파일 보관소 (#947).
 *
 * 고른 `File` 은 메모리에만 있어서, 화면을 벗어나거나 탭이 닫히면 함께 사라진다. 그러면 다시
 * 올리기가 사진 선택기를 다시 여는 것밖에 할 수 없다. 그래서 판을 시작할 때 원본을 기기
 * (IndexedDB)에 한 벌 맡겨 두고, 등록될 때마다 그 파일을 지운다. 남은 파일이 곧 "아직 방에
 * 없는 사진" 이라, 돌아왔을 때 사진을 다시 고르지 않고 그대로 이어 올릴 수 있다.
 *
 * 방마다 한 판의 파일만 둔다. 새 판을 시작하면 그 방의 이전 파일은 지운다.
 *
 * 모든 작업은 한 줄로 세워 차례대로 돌린다. 판이 시작되며 맡긴 파일을 첫 묶음 등록이 지우는
 * 일이 흔한데, 순서가 뒤집히면 지운 파일이 뒤늦게 다시 저장돼 이미 올라간 사진을 또 올리게 된다.
 */
export interface StoredUploadFile {
  /** 판 안에서 파일을 가리키는 키. 이어 올리는 판도 같은 키를 이어서 쓴다. */
  id: string;
  file: File;
}

interface FileRecord extends StoredUploadFile {
  roomId: number;
  /** 고른 순서. 이어 올릴 때 같은 순서로 올린다. */
  order: number;
}

interface FileBackend {
  put: (records: FileRecord[]) => Promise<void>;
  remove: (roomId: number, ids: string[]) => Promise<void>;
  list: (roomId: number) => Promise<FileRecord[]>;
  clear: (roomId: number) => Promise<void>;
  rooms: () => Promise<number[]>;
}

const DB_NAME = "sssok-unfinished-upload";
const STORE = "files";
const ROOM_INDEX = "roomId";

const promisify = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException("aborted", "AbortError"));
  });

const createIndexedDbBackend = (): FileBackend => {
  let opening: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORE, { keyPath: ["roomId", "id"] });
        store.createIndex(ROOM_INDEX, ROOM_INDEX);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error: unknown) => {
      opening = null;
      throw error;
    });
    return opening;
  };

  const roomKeys = async (db: IDBDatabase, roomId: number): Promise<IDBValidKey[]> =>
    promisify(db.transaction(STORE).objectStore(STORE).index(ROOM_INDEX).getAllKeys(roomId));

  return {
    put: async (records) => {
      const db = await open();
      // 한 장씩 따로 맡긴다. 수백 MB 를 한 트랜잭션에 묶으면 하나가 넘쳐도 전부 무른다.
      for (const record of records) {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(record);
        await done(tx);
      }
    },
    remove: async (roomId, ids) => {
      const db = await open();
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      ids.forEach((id) => store.delete([roomId, id]));
      await done(tx);
    },
    list: async (roomId) => {
      const db = await open();
      const records = await promisify<FileRecord[]>(
        db.transaction(STORE).objectStore(STORE).index(ROOM_INDEX).getAll(roomId),
      );
      return records;
    },
    clear: async (roomId) => {
      const db = await open();
      const keys = await roomKeys(db, roomId);
      if (keys.length === 0) return;
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      keys.forEach((key) => store.delete(key));
      await done(tx);
    },
    rooms: async () => {
      const db = await open();
      const keys = await promisify(
        db.transaction(STORE).objectStore(STORE).index(ROOM_INDEX).getAllKeys(),
      );
      return [...new Set(keys.map((key) => (key as [number, string])[0]))];
    },
  };
};

/**
 * IndexedDB 가 없는 환경(테스트 등)에서 쓰는 보관소. 이 페이지 안에서만 남는다 —
 * 앱 안에서 갤러리를 떠났다 돌아오는 경우는 이것으로도 이어 올릴 수 있다.
 */
const createMemoryBackend = (): FileBackend => {
  const records = new Map<string, FileRecord>();
  const keyOf = (roomId: number, id: string): string => `${roomId}:${id}`;
  return {
    put: async (next) => {
      next.forEach((record) => records.set(keyOf(record.roomId, record.id), record));
    },
    remove: async (roomId, ids) => {
      ids.forEach((id) => records.delete(keyOf(roomId, id)));
    },
    list: async (roomId) => [...records.values()].filter((record) => record.roomId === roomId),
    clear: async (roomId) => {
      [...records.values()]
        .filter((record) => record.roomId === roomId)
        .forEach((record) => records.delete(keyOf(roomId, record.id)));
    },
    rooms: async () => [...new Set([...records.values()].map((record) => record.roomId))],
  };
};

let backend: FileBackend | null = null;
let queue: Promise<unknown> = Promise.resolve();
const backendOf = (): FileBackend => {
  backend ??= typeof indexedDB === "undefined" ? createMemoryBackend() : createIndexedDbBackend();
  return backend;
};

/** 테스트가 판마다 빈 보관소로 시작하도록 비운다. */
export const resetUnfinishedFilesForTest = (): void => {
  backend = null;
  queue = Promise.resolve();
};

/** 앞선 작업이 끝난 뒤에 돈다. 앞 작업이 실패해도 줄은 멈추지 않는다. */
const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
  const next = queue.then(job, job);
  queue = next.catch(() => undefined);
  return next;
};

export const createUploadFileId = (): string =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/**
 * 이 방의 이전 파일을 지우고 새 판의 파일을 맡긴다. 다 맡겼으면 참이다.
 *
 * 공간이 모자라 중간에 실패하면 맡긴 것까지 지운다 — 일부만 남으면 이어 올리기가 몇 장을
 * 빠뜨린 채 "다 올렸다" 고 끝난다. 그때는 예전처럼 사진을 다시 고르게 한다.
 */
export const saveUnfinishedFiles = (roomId: number, files: StoredUploadFile[]): Promise<boolean> =>
  enqueue(async () => {
    const store = backendOf();
    try {
      await store.clear(roomId);
      await store.put(files.map((one, order) => ({ ...one, roomId, order })));
      return true;
    } catch {
      await store.clear(roomId).catch(() => undefined);
      return false;
    }
  });

/** 방에 올라간 파일을 지운다. 남은 것만 이어 올린다. */
export const removeUnfinishedFiles = (roomId: number, ids: string[]): Promise<void> =>
  ids.length === 0
    ? Promise.resolve()
    : enqueue(() => backendOf().remove(roomId, ids)).catch(() => undefined);

/** 맡겨 둔 파일을 고른 순서대로 꺼낸다. 꺼내도 지우지 않는다 — 이어 올리는 판이 이어서 쓴다. */
export const loadUnfinishedFiles = (roomId: number): Promise<StoredUploadFile[]> =>
  enqueue(async () => {
    const records = await backendOf().list(roomId);
    return records.sort((a, b) => a.order - b.order).map(({ id, file }) => ({ id, file }));
  }).catch(() => []);

export const clearUnfinishedFiles = (roomId: number): Promise<void> =>
  enqueue(() => backendOf().clear(roomId)).catch(() => undefined);

/**
 * 더는 이어 올릴 수 없는 방의 파일을 지운다. 사진 원본이 기기에 필요 이상 남지 않게 한다.
 * `keep` 이 참인 방만 남긴다.
 */
export const purgeUnfinishedFiles = (keep: (roomId: number) => boolean): Promise<void> =>
  enqueue(async () => {
    const store = backendOf();
    const rooms = await store.rooms();
    for (const roomId of rooms) {
      if (!keep(roomId)) await store.clear(roomId);
    }
  }).catch(() => undefined);
