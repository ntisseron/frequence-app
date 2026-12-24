# Fréquence : API de démonstration

Projet étudiant AZ-305. Application fictive de gestion de festivals : billetterie, paiements par bracelet, affluence.

- `src/server.js` : API (Azure SQL, Cosmos DB, Blob Storage, Key Vault, Service Bus)
- `src/worker.js` : traitement de la file Service Bus

L'authentification passe par une identité managée : aucun mot de passe ni clé dans le code.
L'image est construite par GitHub Actions et stockée dans GitHub Container Registry.
