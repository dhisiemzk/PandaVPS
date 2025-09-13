/**
 * Simple Express backend for PandaVPS Tonkeeper payments.
 * - Serves EJS frontend
 * - Provides /api/create-payment to generate Tonkeeper links
 * - Provides /api/check-payment to check if a payment with ref=<userid> and amount was received
 *
 * NOTE: For blockchain queries we use TonCenter API (you must provide TONCENTER_API_KEY in .env for reliability).
 * If you have another provider (TON RPC) you can swap the request URL.
 */

const express = require('express');
const fetch = require('node-fetch');
const dotenv = require('dotenv');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const bodyParser = require('body-parser');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;
const TON_ADDRESS = process.env.TON_ADDRESS || '';\nconst ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const BASE_URL = process.env.BASE_URL || (`http://localhost:${PORT}`);
const TONCENTER_API_KEY = process.env.TONCENTER_API_KEY || '';

if(!TON_ADDRESS){
  console.warn('WARNING: TON_ADDRESS not set in .env. Set TON_ADDRESS to your receiving address.');
}

app.set('view engine', 'ejs');
app.set('views', path.join(process.cwd(), 'frontend', 'views'));
app.use(express.static(path.join(process.cwd(), 'frontend', 'public')));
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({extended:true}));

// Simple middleware to check admin token if provided via header 'x-admin-token' for protected routes
function checkAdminToken(req, res, next){
  const token = req.headers['x-admin-token'] || '';
  if(ADMIN_TOKEN && token !== ADMIN_TOKEN){
    return res.status(403).json({ error: 'admin token required' });
  }
  next();
}


// Simple sqlite DB to store orders/payments
const dbFile = path.join(process.cwd(), 'backend', 'payments.sqlite');
const db = new sqlite3.Database(dbFile);
db.serialize(()=>{
  db.run(`CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    userid TEXT,
    amount REAL,
    status TEXT,
    created_at INTEGER
  )`);
});

// Serve index
app.get('/', (req, res)=>{
  res.render('index', { tonAddress: TON_ADDRESS, baseUrl: BASE_URL });
});

// API: create payment (generates links and stores an order)
app.post('/api/create-payment', (req, res)=>{
  const amount = parseFloat(req.body.amount);
  const userid = String(req.body.userid || '').trim();
  if(isNaN(amount) || amount <= 0) return res.status(400).json({error:'invalid amount'});
  if(!userid) return res.status(400).json({error:'userid required'});

  const orderId = `${Date.now()}_${Math.random().toString(36).slice(2,9)}`;
  const amountNano = Math.round(amount * 1e9);
  const text = `ref=${userid}`;
  const httpsLink = `https://app.tonkeeper.com/transfer/${TON_ADDRESS}?amount=${amountNano}&text=${encodeURIComponent(text)}`;
  const tonLink = `ton://transfer/${TON_ADDRESS}?amount=${amountNano}&text=${encodeURIComponent(text)}`;

  // Insert into DB
  db.run(`INSERT INTO payments (id, userid, amount, status, created_at) VALUES (?,?,?,?,?)`,
    [orderId, userid, amount, 'pending', Date.now()], (err)=>{
      if(err){
        console.error('DB insert error', err);
      }
      res.json({ orderId, httpsLink, tonLink, amount, userid });
    });
});

// API: check payment by orderId
app.get('/api/check-payment', async (req, res)=>{
  const orderId = String(req.query.orderId || '');
  if(!orderId) return res.status(400).json({error:'orderId required'});

  db.get(`SELECT * FROM payments WHERE id = ?`, [orderId], async (err, row)=>{
    if(err) return res.status(500).json({error:'db error'});
    if(!row) return res.status(404).json({error:'order not found'});

    // If already confirmed, respond
    if(row.status === 'confirmed') return res.json({status:'confirmed', order:row});

    // Query TonCenter (or other provider) for incoming transactions to TON_ADDRESS
    try{
      const providerUrl = 'https://toncenter.com/api/v2/getTransactions';
      const body = { address: TON_ADDRESS, limit: 50 };
      const headers = { 'Content-Type':'application/json' };
      if(TONCENTER_API_KEY) headers['X-API-KEY'] = TONCENTER_API_KEY;

      const r = await fetch(providerUrl, { method: 'POST', body: JSON.stringify(body), headers });
      const data = await r.json();

      // TonCenter response format: { ok: true, result: [ {id, in_msg, out_msgs, ...}, ... ] }
      // We will search for an incoming message where:
      // - value equals the required amount (in nanoton) and
      // - text/comment contains ref=<userid>
      const targetNano = Math.round(row.amount * 1e9);

      let found = false;
      if(data && data.ok && Array.isArray(data.result)){
        for(const tx of data.result){
          // Many providers include value in tx.in_msg.value or tx.out_msgs[].value
          // Check in_msg
          if(tx.in_msg){
            const msg = tx.in_msg;
            const val = Number(msg.value || 0);
            // msg.data may contain text comment depending on encoding; try msg.text or msg.body
            const text = (msg.text || msg.body || '').toString();
            if(val === targetNano && text.includes(`ref=${row.userid}`)){
              found = true;
              break;
            }
          }
          // Check other possible fields (out_msgs)
          if(tx.out_msgs && Array.isArray(tx.out_msgs)){
            for(const m of tx.out_msgs){
              const val = Number(m.value || 0);
              const text = (m.text || m.body || '').toString();
              if(val === targetNano && text.includes(`ref=${row.userid}`)){
                found = true;
                break;
              }
            }
          }
          if(found) break;
        }
      } else {
        console.warn('toncenter returned unexpected:', data && data.error ? data.error : 'no result');
      }

      if(found){
        db.run(`UPDATE payments SET status = 'confirmed' WHERE id = ?`, [orderId]);
        db.get(`SELECT * FROM payments WHERE id = ?`, [orderId], (err2, updated)=>{
          return res.json({ status:'confirmed', order: updated });
        });
      } else {
        return res.json({ status:'pending', order: row, providerResponse: data });
      }

    }catch(e){
      console.error('Error querying provider', e.toString());
      return res.status(500).json({error:'provider error', details:e.toString()});
    }
  });
});

// API: list recent payments (for history)
app.get('/api/payments', checkAdminToken, (req, res)=>{
  db.all(`SELECT * FROM payments ORDER BY created_at DESC LIMIT 100`, [], (err, rows)=>{
    if(err) return res.status(500).json({error:'db error'});
    res.json({ payments: rows });
  });
});

app.listen(PORT, ()=> console.log(`Server started on port ${PORT}`));
