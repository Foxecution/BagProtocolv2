# Projeyi kendi bilgisayarında çalıştırma

BAG yalnızca test ağlarında çalışır: Robinhood Chain, Base Sepolia, Arbitrum Sepolia ve Stellar testnet. Buradaki
paraların değeri yoktur ve aşağıdaki adımların hiçbiri para harcatmaz.

> Private key ve şifreleri yalnızca `.env.local` dosyasına yaz. Bu dosya GitHub'a gitmez. `.env.example` dosyasına
> gerçek değer yazma.

## 1. Kur

[Node.js 24](https://nodejs.org) gerekir. Klasörü VS Code'da aç, terminalde çalıştır:

```bash
npm ci
npm run dev
```

Site `http://localhost:3000` adresinde açılır. Veritabanı bağlı değilken ana sayfa görünür, ama sepetler, giriş ve
portföy çalışmaz.

## 2. Veritabanını bağla

1. [supabase.com](https://supabase.com) üzerinde ücretsiz, **yeni** bir proje aç. Eski projeyi kullanma: içinde ana ağ
   kayıtları var.
2. SQL editöründe `supabase/schema.sql` dosyasının tamamını çalıştır.
3. Proje klasöründe `.env.local` adında bir dosya oluştur:

```
SUPABASE_URL_TESTNET=https://PROJE.supabase.co
SUPABASE_SERVICE_ROLE_KEY_TESTNET=...
SESSION_SECRET=uzun-rastgele-bir-metin
CRON_SECRET=baska-uzun-rastgele-bir-metin
NEXT_PUBLIC_IDLE_YIELD=true
```

4. Test varlıklarını ekle: `npx tsx scripts/seed-input-assets.ts`
5. `npm run dev` komutunu durdurup yeniden başlat.

Kontrat adresleri `lib/config/deployments.ts` içinde hazır, ayrıca yazman gerekmez.

## 3. İsteğe bağlı ayarlar

| Ayar | Ne için |
|---|---|
| `REDEEM_SETTLEMENT_ATTESTOR_PRIVATE_KEY` | Creator ücreti olan sepetlerin satışı. Kontratların tanıdığı imza anahtarı olmalı |
| `AUTOMATION_*` | Otomatik alım ve dengeleme, bkz. [AUTOMATION.md](AUTOMATION.md) |
| `ALCHEMY_API_KEY` | Daha hızlı ağ bağlantısı. Boşsa ağların herkese açık adresleri kullanılır |

## 4. Dene

1. Cüzdanını siteye bağla. Site test ağını eklemeni ister.
2. Test parası al: Base Sepolia ve Arbitrum Sepolia için ETH, Circle'ın [USDC musluğu](https://faucet.circle.com),
   Stellar için friendbot.
3. **Swap** sayfasında küçük bir takas yap, sonra **Invest** sayfasından bir sepet al ve sat.

## 5. İnternete koy

Ücretsiz yayın adımları: [HOSTING.md](HOSTING.md). Hangi özelliğin hangi ağda gerçekten denendiği:
`lib/landing/feature-status.ts` ve [STATUS.md](STATUS.md).
