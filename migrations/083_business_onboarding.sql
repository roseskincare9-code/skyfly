-- Guided onboarding for new businesses (/businesses/:id/welcome): what kind of business it is, its goals and
-- challenges, and how far the owner got. The category, location and website go into the existing advertising
-- profile (ad_profiles), so the AI Media Buyer never asks them again. A row is created when a business signs
-- up; businesses that existed before have none and are never prompted. Additive only.
CREATE TABLE IF NOT EXISTS business_onboarding (
  business_id BIGINT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  business_type TEXT CHECK (business_type IN ('products', 'services', 'both')),
  goals TEXT[] NOT NULL DEFAULT '{}',
  challenges TEXT[] NOT NULL DEFAULT '{}',
  steps_done TEXT[] NOT NULL DEFAULT '{}',
  completed_at TIMESTAMPTZ,
  completed_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
