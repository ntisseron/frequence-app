// Logique métier partagée : confirmation d'un billet (appelée par l'API en mode direct, ou par le worker).
import { getPool, mssql, blobs, region } from './azure.js';

export async function lireBillet(id) {
  const pool = await getPool();
  const r = await pool.request()
    .input('id', mssql.UniqueIdentifier, id)
    .query('SELECT id, festival, titulaire, categorie, prix, statut, facture, cree_le, confirme_le FROM dbo.billets WHERE id = @id');
  return r.recordset[0] || null;
}

// 1. écrit la facture dans Blob (conteneur « factures », immuable) → déclenche Event Grid → fonction envoyerBillet
// 2. passe le billet au statut « confirme » dans SQL
export async function confirmerBillet(id) {
  const billet = await lireBillet(id);
  if (!billet) throw new Error(`Billet ${id} introuvable`);
  if (billet.statut === 'confirme') return billet; // traitement idempotent (message reçu deux fois)

  const facture = {
    numero: `FAC-${new Date().getFullYear()}-${id.slice(0, 8).toUpperCase()}`,
    billetId: id,
    festival: billet.festival,
    titulaire: billet.titulaire,
    categorie: billet.categorie,
    montantTTC: Number(billet.prix),
    tva: 'TVA 5,5 % incluse',
    emiseLe: new Date().toISOString(),
    emisePar: `frequence-${region}`,
  };
  const nom = `${id}.json`;
  const blob = blobs().getContainerClient('factures').getBlockBlobClient(nom);
  const corps = JSON.stringify(facture, null, 2);
  try {
    await blob.upload(corps, Buffer.byteLength(corps), {
      blobHTTPHeaders: { blobContentType: 'application/json' },
      conditions: { ifNoneMatch: '*' }, // une facture n'est jamais réécrite
    });
  } catch (err) {
    // 409/412 : facture déjà émise lors d'une tentative précédente → on poursuit
    if (err.statusCode !== 409 && err.statusCode !== 412) throw err;
  }

  const pool = await getPool();
  await pool.request()
    .input('id', mssql.UniqueIdentifier, id)
    .input('facture', mssql.NVarChar(400), blob.url)
    .query("UPDATE dbo.billets SET statut = 'confirme', facture = @facture, confirme_le = SYSUTCDATETIME() WHERE id = @id");
  return lireBillet(id);
}
