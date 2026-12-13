-- 0041: the Auto Trader subscription plan (Stripe price in STRIPE_PRICE_AUTOTRADER).
ALTER TYPE "plan" ADD VALUE IF NOT EXISTS 'autotrader';
