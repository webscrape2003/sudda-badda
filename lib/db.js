const { MongoClient } = require('mongodb');
const { BufferJSON, initAuthCreds, proto } = require('@whiskeysockets/baileys');

let client = null;
let authCol = null;
let metaCol = null;

async function connectDB(uri) {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
    await client.connect();
    const db = client.db(process.env.MONGODB_DB || 'oldstudio');
    authCol = db.collection('auth_state');
    metaCol = db.collection('meta');
    await authCol.createIndex({ userId: 1 });
    console.log('[DB] MongoDB connected ✅');
}

function isReady() {
    return !!authCol;
}

// ---- Baileys auth state stored in MongoDB ----
async function useMongoAuthState(userId) {
    const id = (name) => `${userId}:${name}`;
    const enc = (v) => JSON.stringify(v, BufferJSON.replacer);
    const dec = (s) => JSON.parse(s, BufferJSON.reviver);

    const read = async (name) => {
        const doc = await authCol.findOne({ _id: id(name) });
        return doc ? dec(doc.value) : null;
    };
    const write = (name, value) =>
        authCol.replaceOne({ _id: id(name) }, { _id: id(name), userId, value: enc(value) }, { upsert: true });

    const creds = (await read('creds')) || initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    const docs = await authCol.find({ _id: { $in: ids.map((i) => id(`${type}-${i}`)) } }).toArray();
                    const map = new Map(docs.map((d) => [d._id, d.value]));
                    for (const i of ids) {
                        const raw = map.get(id(`${type}-${i}`));
                        if (!raw) continue;
                        let value = dec(raw);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[i] = value;
                    }
                    return data;
                },
                set: async (data) => {
                    const ops = [];
                    for (const category in data) {
                        for (const key in data[category]) {
                            const value = data[category][key];
                            const _id = id(`${category}-${key}`);
                            if (value) {
                                ops.push({ replaceOne: { filter: { _id }, replacement: { _id, userId, value: enc(value) }, upsert: true } });
                            } else {
                                ops.push({ deleteOne: { filter: { _id } } });
                            }
                        }
                    }
                    if (ops.length) await authCol.bulkWrite(ops, { ordered: false });
                }
            }
        },
        saveCreds: () => write('creds', creds)
    };
}

async function clearSession(userId) {
    if (authCol) await authCol.deleteMany({ userId });
}

async function listSessionIds() {
    if (!authCol) return [];
    const docs = await authCol.find({ _id: { $regex: ':creds$' } }, { projection: { userId: 1 } }).toArray();
    return docs.map((d) => d.userId);
}

// ---- Small key/value store for bot data ----
async function loadMeta(key, fallback) {
    if (!metaCol) return fallback;
    const doc = await metaCol.findOne({ _id: key });
    return doc ? doc.value : fallback;
}

async function saveMeta(key, value) {
    if (!metaCol) return;
    await metaCol.replaceOne({ _id: key }, { _id: key, value }, { upsert: true });
}

module.exports = { connectDB, isReady, useMongoAuthState, clearSession, listSessionIds, loadMeta, saveMeta };
