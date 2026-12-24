// Clients Azure partagés par l'API et le worker.
// Aucune clé ni mot de passe : tout passe par l'identité managée (DefaultAzureCredential lit AZURE_CLIENT_ID).
import { DefaultAzureCredential } from '@azure/identity';
import mssql from 'mssql';
import { CosmosClient } from '@azure/cosmos';
import { BlobServiceClient } from '@azure/storage-blob';
import { SecretClient } from '@azure/keyvault-secrets';
import { ServiceBusClient } from '@azure/service-bus';

const env = process.env;
export const region = env.REGION || 'local';
export const credential = new DefaultAzureCredential();

// ---------------------------------------------------------------- Azure SQL
// Jeton Entra ID valable ~1 h : le pool est recréé avant son expiration.
let poolPromise = null;
let poolExpires = 0;

async function createPool() {
  const token = await credential.getToken('https://database.windows.net/.default');
  const pool = await new mssql.ConnectionPool({
    server: env.SQL_SERVER,
    database: env.SQL_DATABASE,
    port: 1433,
    options: { encrypt: true },
    pool: { max: 10, idleTimeoutMillis: 30000 },
    connectionTimeout: 30000, // la base gratuite peut sortir de pause (~1 min au premier appel)
    authentication: { type: 'azure-active-directory-access-token', options: { token: token.token } },
  }).connect();
  poolExpires = token.expiresOnTimestamp - 5 * 60 * 1000;
  return pool;
}

export async function getPool() {
  if (!env.SQL_SERVER) throw new Error('SQL_SERVER non configuré');
  if (!poolPromise || Date.now() > poolExpires) {
    const previous = poolPromise;
    poolPromise = createPool().catch((err) => { poolPromise = null; throw err; });
    if (previous) previous.then((p) => p.close()).catch(() => {});
  }
  return poolPromise;
}
export { mssql };

// ---------------------------------------------------------------- Cosmos DB
let cosmosDb = null;
export function cosmos() {
  if (!env.COSMOS_ENDPOINT) throw new Error('COSMOS_ENDPOINT non configuré');
  if (!cosmosDb) {
    cosmosDb = new CosmosClient({ endpoint: env.COSMOS_ENDPOINT, aadCredentials: credential }).database('frequence');
  }
  return cosmosDb;
}

// ---------------------------------------------------------------- Blob Storage
let blobService = null;
export function blobs() {
  if (!env.STORAGE_ACCOUNT) throw new Error('STORAGE_ACCOUNT non configuré');
  if (!blobService) {
    blobService = new BlobServiceClient(`https://${env.STORAGE_ACCOUNT}.blob.core.windows.net`, credential);
  }
  return blobService;
}

// ---------------------------------------------------------------- Key Vault
let pspKey = null;
export async function getPspKey() {
  if (!env.KEY_VAULT_URL) throw new Error('KEY_VAULT_URL non configuré');
  if (!pspKey) {
    const secret = await new SecretClient(env.KEY_VAULT_URL, credential).getSecret('psp-api-key');
    pspKey = secret.value;
  }
  return pspKey;
}

// ---------------------------------------------------------------- Service Bus (optionnel)
let sbClient = null;
export function serviceBus() {
  if (!env.SERVICEBUS_NAMESPACE) return null;
  if (!sbClient) sbClient = new ServiceBusClient(`${env.SERVICEBUS_NAMESPACE}.servicebus.windows.net`, credential);
  return sbClient;
}
