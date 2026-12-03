-- Walk start/complete can now be saved on the walker's phone with no signal
-- and reach the database later. Put the time the walker actually tapped
-- into the client's text, so a text that arrives late still shows when the
-- walk really started and finished. Business times are Eastern.
CREATE OR REPLACE FUNCTION public.walks_notify()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_client_id uuid;
  v_client_user_id uuid;
  v_dog_name text;
  v_walker_name text;
  v_just_started boolean;
  v_just_completed boolean;
  v_msg text;
BEGIN
  SELECT c.id, c.user_id, d.name INTO v_client_id, v_client_user_id, v_dog_name
  FROM walk_requests wr
  JOIN clients c ON c.id = wr.client_id
  LEFT JOIN dogs d ON d.id = wr.dog_id
  WHERE wr.id = NEW.walk_request_id;

  SELECT name INTO v_walker_name FROM users WHERE id = NEW.walker_id;

  v_just_started := NEW.started_at IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.started_at IS NULL);
  v_just_completed := NEW.completed_at IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.completed_at IS NULL);

  IF v_just_started THEN
    v_msg := 'FetchUs: ' || COALESCE(v_walker_name, 'Your walker') || ' started ' || COALESCE(v_dog_name, 'your dog') || '''s walk at '
      || to_char(NEW.started_at AT TIME ZONE 'America/New_York', 'FMHH12:MI AM') || '. Reply STOP to opt out.';
    INSERT INTO notifications (user_id, type, message, secondary_of_client_id) VALUES
      (v_client_user_id, 'walk_started', v_msg, NULL),
      (NULL, 'walk_started', v_msg, v_client_id);
  END IF;

  IF v_just_completed THEN
    v_msg := 'FetchUs: ' || COALESCE(v_walker_name, 'Your walker') || ' completed ' || COALESCE(v_dog_name, 'your dog') || '''s walk at '
      || to_char(NEW.completed_at AT TIME ZONE 'America/New_York', 'FMHH12:MI AM') || '. Have a great day! Reply STOP to opt out.';
    INSERT INTO notifications (user_id, type, message, secondary_of_client_id) VALUES
      (v_client_user_id, 'walk_completed', v_msg, NULL),
      (NULL, 'walk_completed', v_msg, v_client_id);
  END IF;

  RETURN NEW;
END;
$function$;
