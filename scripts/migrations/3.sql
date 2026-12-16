ALTER TABLE messages ADD COLUMN public_answer text,
  ADD COLUMN send_order bigint GENERATED ALWAYS AS IDENTITY;
