// পাসওয়ার্ড ভুলে গেলে: node scripts/reset-password.js
// প্যানেল থেকে বদলানো পাসওয়ার্ড মুছে দেয় — তারপর .env ফাইলের ADMIN_PASSWORD দিয়ে আবার ঢোকা যায়।
require('dotenv').config();
const db = require('../src/db').init();
const n = db.prepare("DELETE FROM app_settings WHERE key = 'admin_password'").run().changes;
console.log(n ? '✓ বদলানো পাসওয়ার্ড মুছে দেওয়া হয়েছে।' : 'প্যানেল থেকে কোনো পাসওয়ার্ড বদলানো ছিল না।');
console.log(process.env.ADMIN_PASSWORD ? 'এখন .env ফাইলের ADMIN_PASSWORD দিয়ে লগইন করুন, তারপর প্যানেল থেকে নতুন পাসওয়ার্ড দিন।' : '⚠ .env ফাইলে ADMIN_PASSWORD দেওয়া নেই — আগে সেটা বসান, না হলে লগইন করা যাবে না।');
