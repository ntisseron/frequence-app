// Worker Fréquence : consomme la file Service Bus « commandes » et confirme les billets.
// Container Apps le démarre (de 0 à 5 réplicas) selon la longueur de la file (règle KEDA).
import { serviceBus, region } from './azure.js';
import { confirmerBillet } from './metier.js';

const sb = serviceBus();
if (!sb) {
  console.error('SERVICEBUS_NAMESPACE non configuré');
  process.exit(1);
}

const receiver = sb.createReceiver('commandes');
receiver.subscribe(
  {
    async processMessage(message) {
      const { billetId } = message.body || {};
      const t0 = Date.now();
      const billet = await confirmerBillet(billetId); // en cas d'erreur : message relivré (5 fois max, puis file morte)
      console.log(JSON.stringify({ region, evenement: 'billet_confirme', billetId, statut: billet.statut, ms: Date.now() - t0, tentative: message.deliveryCount }));
    },
    async processError(args) {
      console.error(JSON.stringify({ region, evenement: 'erreur_worker', source: args.errorSource, message: args.error.message }));
    },
  },
  { maxConcurrentCalls: 10 },
);
console.log(`Worker Fréquence (${region}) en attente de messages sur « commandes »`);

const arreter = async () => { await receiver.close(); await sb.close(); process.exit(0); };
process.on('SIGTERM', arreter);
process.on('SIGINT', arreter);
