import 'dotenv/config';
import pg from 'pg';
import { poolConfig } from './config.js';
if (process.env.NODE_ENV !== 'development' || process.env.ALLOW_DEMO_SEED !== 'true') throw new Error('Demo seeding requires NODE_ENV=development and ALLOW_DEMO_SEED=true');
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const targetUrl = new URL(process.env.DATABASE_URL);
const target = `${targetUrl.hostname}/${decodeURIComponent(targetUrl.pathname.slice(1))}`;
if (!process.env.DEMO_SEED_TARGET || process.env.DEMO_SEED_TARGET !== target) throw new Error(`Set DEMO_SEED_TARGET to the exact development database target: ${target}`);
const { Pool } = pg;
const pool = new Pool(poolConfig({ max: 1, connectionTimeoutMillis: 10000 }));
try {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const b = await c.query("INSERT INTO businesses(name,slug,description,phone,email,address) VALUES('Glow Beauty Studio','glow-beauty-studio','Demonstration salon data for local development.','+254700000000','demo@example.invalid','Nairobi, Kenya') ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name RETURNING id");
    const businessId = b.rows[0].id;
    const staff = await c.query("INSERT INTO staff(business_id,name,role) SELECT $1,v.name,v.role FROM (VALUES ('Njeri Mwangi','Hair stylist'),('Faith Kamau','Nail technician')) AS v(name,role) WHERE NOT EXISTS (SELECT 1 FROM staff s WHERE s.business_id=$1 AND s.name=v.name) RETURNING id,name", [businessId]);
    const services = await c.query("INSERT INTO services(business_id,name,description,duration_minutes,price_kes) SELECT $1,v.name,'Demonstration service',v.duration,v.price FROM (VALUES ('Silk press',90,4500),('Gel manicure',60,2800),('Knotless braids',240,8500)) AS v(name,duration,price) WHERE NOT EXISTS (SELECT 1 FROM services s WHERE s.business_id=$1 AND s.name=v.name) RETURNING id,name", [businessId]);
    const currentStaff = await c.query('SELECT id FROM staff WHERE business_id=$1 ORDER BY name', [businessId]);
    const currentServices = await c.query('SELECT id FROM services WHERE business_id=$1 ORDER BY name', [businessId]);
    for (let i = 0; i < currentStaff.rows.length; i++) for (let j = 0; j < currentServices.rows.length; j++) await c.query('INSERT INTO staff_services(business_id,staff_id,service_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [businessId, currentStaff.rows[i].id, currentServices.rows[j].id]);
    for (const person of currentStaff.rows) for (let weekday = 1; weekday <= 6; weekday++) await c.query("INSERT INTO staff_schedules(business_id,staff_id,weekday,start_time,end_time) SELECT $1,$2,$3,'09:00','18:00' WHERE NOT EXISTS (SELECT 1 FROM staff_schedules WHERE business_id=$1 AND staff_id=$2 AND weekday=$3)", [businessId, person.id, weekday]);
    await c.query('INSERT INTO business_settings(business_id) VALUES($1) ON CONFLICT DO NOTHING', [businessId]);
    await c.query('COMMIT');
    console.log('Development demo salon is ready. It contains no customer or appointment data.');
  } catch (error) { await c.query('ROLLBACK'); throw error; } finally { c.release(); }
} finally { await pool.end(); }
