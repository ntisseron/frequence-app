// API Fréquence (démo AZ-305) : billetterie (SQL), paiements bracelet (Cosmos DB), affluence (Cosmos DB).
import express from 'express';
import crypto from 'node:crypto';
import { getPool, mssql, cosmos, blobs, getPspKey, serviceBus, region } from './azure.js';
import { lireBillet, confirmerBillet } from './metier.js';

const app = express();
app.use(express.json({ limit: '16kb' }));
const VERSION = '1.0.0';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Journal d'accès minimal (visible dans Log Analytics : table ContainerAppConsoleLogs_CL)
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => console.log(JSON.stringify({ region, methode: req.method, chemin: req.path, statut: res.statusCode, ms: Date.now() - t0 })));
  next();
});

// Seul le trafic venant de NOTRE Front Door est accepté une fois FRONTDOOR_ID défini
app.use((req, res, next) => {
  const fdid = process.env.FRONTDOOR_ID;
  if (fdid && req.path !== '/health' && req.get('x-azure-fdid') !== fdid) {
    return res.status(403).json({ erreur: 'Accès direct interdit : passez par Front Door' });
  }
  next();
});

// Sonde de vie (utilisée par Front Door) : ne dépend d'aucun autre service
app.get('/health', (req, res) => res.json({ statut: 'ok', service: 'frequence-api', region, version: VERSION }));

// Diagnostic : vérifie la communication avec chaque service de l'architecture
app.get('/api/diagnostic', async (req, res) => {
  const verifier = async (nom, fn) => {
    const t0 = Date.now();
    try { return { service: nom, ok: true, detail: await fn(), ms: Date.now() - t0 }; }
    catch (e) { return { service: nom, ok: false, detail: e.message, ms: Date.now() - t0 }; }
  };
  const resultats = await Promise.all([
    verifier('Azure SQL', async () => {
      const r = await (await getPool()).request().query('SELECT COUNT(*) AS n FROM dbo.billets');
      return `${r.recordset[0].n} billet(s) en base`;
    }),
    verifier('Cosmos DB', async () => {
      const { resources } = await cosmos().container('paiements').items.query('SELECT VALUE COUNT(1) FROM c').fetchAll();
      return `${resources[0]} paiement(s)`;
    }),
    verifier('Blob Storage', async () => {
      const ok = await blobs().getContainerClient('factures').exists();
      return ok ? 'conteneur factures accessible' : 'conteneur factures absent';
    }),
    verifier('Key Vault', async () => `secret psp-api-key lu (${(await getPspKey()).length} caractères, valeur masquée)`),
    verifier('Service Bus', async () => {
      const sb = serviceBus();
      if (!sb) return 'non configuré : confirmation synchrone';
      const sender = sb.createSender('commandes');
      await sender.close();
      return 'file commandes configurée';
    }),
  ]);
  res.status(resultats.every((r) => r.ok) ? 200 : 503).json({ region, resultats });
});

// ---------------------------------------------------------------- Billetterie (Azure SQL)
app.post('/api/billets', async (req, res) => {
  const { festival, titulaire, email, categorie = 'pass-1-jour', prix } = req.body || {};
  if (!festival || !titulaire || !email || !(Number(prix) > 0)) {
    return res.status(400).json({ erreur: 'Champs requis : festival, titulaire, email, prix (> 0)' });
  }
  try {
    // Le paiement est délégué au prestataire PCI-DSS : on n'utilise que sa clé d'API (Key Vault), jamais de carte
    await getPspKey();
    const id = crypto.randomUUID();
    const pool = await getPool();
    await pool.request()
      .input('id', mssql.UniqueIdentifier, id)
      .input('festival', mssql.NVarChar(100), festival)
      .input('titulaire', mssql.NVarChar(200), titulaire)
      .input('email', mssql.NVarChar(200), email)
      .input('categorie', mssql.NVarChar(50), categorie)
      .input('prix', mssql.Decimal(8, 2), Number(prix))
      .query("INSERT INTO dbo.billets (id, festival, titulaire, email, categorie, prix, statut) VALUES (@id, @festival, @titulaire, @email, @categorie, @prix, 'en_attente')");

    const sb = serviceBus();
    if (sb) {
      // Mode asynchrone : le worker confirmera le billet (absorbe les pics d'ouverture des ventes)
      const sender = sb.createSender('commandes');
      await sender.sendMessages({ body: { billetId: id }, messageId: id, contentType: 'application/json' });
      await sender.close();
      return res.status(202).json({ id, statut: 'en_attente', traitement: 'Service Bus → worker' });
    }
    const billet = await confirmerBillet(id);
    return res.status(201).json({ ...billet, traitement: 'synchrone' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erreur: e.message });
  }
});

app.get('/api/billets/:id', async (req, res) => {
  if (!uuid.test(req.params.id)) return res.status(400).json({ erreur: 'Identifiant invalide' });
  try {
    const billet = await lireBillet(req.params.id);
    return billet ? res.json(billet) : res.status(404).json({ erreur: 'Billet introuvable' });
  } catch (e) {
    return res.status(500).json({ erreur: e.message });
  }
});

// ---------------------------------------------------------------- Paiements bracelet (Cosmos DB)
app.post('/api/paiements', async (req, res) => {
  const { braceletId, montant, bar, festival = 'demo' } = req.body || {};
  if (!braceletId || !bar || !(Number(montant) > 0)) {
    return res.status(400).json({ erreur: 'Champs requis : braceletId, bar, montant (> 0)' });
  }
  const t0 = Date.now();
  try {
    const paiement = {
      id: crypto.randomUUID(), braceletId, festival, bar,
      montant: Math.round(Number(montant) * 100) / 100,
      horodatage: new Date().toISOString(), region,
    };
    const { requestCharge } = await cosmos().container('paiements').items.create(paiement);
    return res.status(201).json({ ...paiement, dureeMs: Date.now() - t0, coutRU: requestCharge });
  } catch (e) {
    return res.status(500).json({ erreur: e.message });
  }
});

app.get('/api/bracelets/:id', async (req, res) => {
  try {
    const { resources, requestCharge } = await cosmos().container('paiements').items
      .query({ query: 'SELECT c.id, c.bar, c.montant, c.horodatage FROM c WHERE c.braceletId = @b ORDER BY c.horodatage DESC',
               parameters: [{ name: '@b', value: req.params.id }] }, { partitionKey: req.params.id })
      .fetchAll();
    const total = resources.reduce((s, p) => s + p.montant, 0);
    return res.json({ braceletId: req.params.id, nombre: resources.length, total: Math.round(total * 100) / 100, coutRU: requestCharge, paiements: resources });
  } catch (e) {
    return res.status(500).json({ erreur: e.message });
  }
});

// ---------------------------------------------------------------- Affluence (Stream Analytics → Cosmos DB)
app.get('/api/affluence', async (req, res) => {
  try {
    const { resources } = await cosmos().container('affluence').items
      .query('SELECT c.zoneId, c.festivalId, c.passages10s, c.entrees10s, c.sorties10s, c.finFenetre FROM c')
      .fetchAll();
    resources.sort((a, b) => b.passages10s - a.passages10s);
    return res.json({ misAJour: new Date().toISOString(), zones: resources });
  } catch (e) {
    return res.status(500).json({ erreur: e.message });
  }
});

const port = Number(process.env.PORT || 8080);
app.listen(port, () => console.log(`API Fréquence (${region}) à l'écoute sur ${port}`));
