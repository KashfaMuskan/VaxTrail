import json
import os
import uuid
from datetime import datetime, timezone

import boto3

ddb = boto3.resource("dynamodb")
children = ddb.Table(os.environ["CHILDREN_TABLE"])
events = ddb.Table(os.environ["EVENTS_TABLE"])
ses = boto3.client("ses", region_name=os.environ.get("AWS_REGION_NAME"))


def stamp():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def log_event(child_id, kind, title, dose_id, channel="dashboard"):
    item = {"childId": child_id, "eventKey": f"{stamp()}#{uuid.uuid4().hex[:8]}", "kind": kind, "title": title, "doseId": dose_id, "createdAt": stamp(), "channel": channel}
    events.put_item(Item=item)
    return item


def email_if_configured(recipient, subject, message):
    sender = os.environ.get("SENDER_EMAIL", "").strip()
    if not sender or not recipient:
        return False
    ses.send_email(Source=sender, Destination={"ToAddresses": [recipient]}, Message={"Subject": {"Data": subject}, "Body": {"Text": {"Data": message}}})
    return True


def lambda_handler(event, context):
    action = event.get("action")
    child_id = event.get("childId")
    dose_id = event.get("doseId")
    child = children.get_item(Key={"childId": child_id}).get("Item") if child_id else None
    demo = event.get("demo") is True

    if action == "reminder":
        dose = next((item for item in (child or {}).get("doses", []) if item["id"] == dose_id), None)
        if dose and dose.get("status") == "complete":
            log_event(child_id, "reminder-skipped", f"Reminder skipped; {dose['label']} was already recorded", dose_id)
            return {"ok": True, "skipped": True}
        label = dose["label"] if dose else "6-week demo dose"
        sent = email_if_configured((child or {}).get("parentEmail"), "VaxTrail reminder", f"A vaccination milestone for {child.get('displayName', 'your child')} is coming up: {label}. Please confirm the current schedule and visit details with a qualified health worker.")
        log_event(child_id, "reminder", f"Parent reminder: {label}", dose_id, "email + dashboard" if sent else "dashboard demo")
        return {"ok": True, "emailSent": sent}

    if action == "check":
        dose = next((item for item in (child or {}).get("doses", []) if item["id"] == dose_id), None)
        return {"completed": bool(dose and dose.get("status") == "complete")}

    if action == "escalate":
        worker = (child or {}).get("workerEmail")
        sent = email_if_configured(worker, "VaxTrail follow-up needed", f"A dose reminder for {child.get('displayName', 'a demo child')} remains unconfirmed. Please follow up with the caregiver and verify the applicable schedule.")
        log_event(child_id, "escalation", "Health-worker follow-up requested", dose_id, "email + dashboard" if sent else "dashboard demo")
        return {"ok": True, "emailSent": sent, "demo": demo}

    return {"ok": False, "error": "Unknown workflow action."}

