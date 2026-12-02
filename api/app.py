import json
import os
import uuid
from datetime import date, datetime, timedelta, timezone

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError

from schedule import MILESTONES, SCHEDULE_SOURCE, SCHEDULE_VERSION, milestone_date

ddb = boto3.resource("dynamodb")
children = ddb.Table(os.environ["CHILDREN_TABLE"])
events = ddb.Table(os.environ["EVENTS_TABLE"])
s3 = boto3.client("s3")
sfn = boto3.client("stepfunctions")

OWNER_INDEX = "OwnerSubIndex"


def now():
    return datetime.now(timezone.utc)


def iso(value):
    return (
        value.astimezone(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def response(status, body):
    return {
        "statusCode": status,
        "headers": {
            "content-type": "application/json",
            "cache-control": "no-store",
        },
        "body": json.dumps(body, default=str),
    }


def create_pdf(lines):
    safe = [
        str(line).replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        for line in lines
    ]
    commands = ["BT", "/F1 18 Tf", "50 780 Td", f"({safe[0]}) Tj", "/F1 11 Tf"]
    for line in safe[1:]:
        commands.extend(["0 -24 Td", f"({line}) Tj"])
    commands.append("ET")

    stream = "\n".join(commands).encode("latin-1", "replace")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] "
        b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n"
        + stream + b"\nendstream",
    ]
    pdf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for number, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f"{number} 0 obj\n".encode() + obj + b"\nendobj\n")

    xref = len(pdf)
    pdf.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for offset in offsets[1:]:
        pdf.extend(f"{offset:010d} 00000 n \n".encode())
    pdf.extend(
        f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\n"
        f"startxref\n{xref}\n%%EOF".encode()
    )
    return bytes(pdf)


def write_card(child):
    key = f"cards/{child['childId']}.pdf"
    lines = [
        "VaxTrail | Vaccination Record (Demo)",
        f"Child: {child['displayName']}",
        f"Date of birth: {child['dateOfBirth']}",
        "",
        "Milestones (confirm with a qualified health worker):",
    ]
    for dose in child["doses"]:
        lines.append(f"{dose['label']} - {dose['status'].upper()} - {dose['dueAt'][:10]}")
    lines.extend([
        "",
        f"Schedule source: {SCHEDULE_VERSION}",
        "Prototype only; not medical advice.",
    ])
    s3.put_object(
        Bucket=os.environ["CARDS_BUCKET"],
        Key=key,
        Body=create_pdf(lines),
        ContentType="application/pdf",
        ServerSideEncryption="AES256",
        CacheControl="private, no-store",
    )
    return key


def start_dose_workflow(child, dose):
    due = datetime.fromisoformat(dose["dueAt"].replace("Z", "+00:00"))
    current = now()
    reminder = max(current, due - timedelta(days=7))
    escalate = max(due + timedelta(days=2), current + timedelta(days=2))
    sfn.start_execution(
        stateMachineArn=os.environ["REMINDER_STATE_MACHINE"],
        name=f"dose-{child['childId'][:8]}-{dose['id']}-{uuid.uuid4().hex[:6]}",
        input=json.dumps({
            "childId": child["childId"],
            "doseId": dose["id"],
            "reminderAt": iso(reminder),
            "dueAt": iso(due),
            "escalateAt": iso(escalate),
            "demo": False,
        }),
    )


def child_payload(child):
    return {key: value for key, value in child.items() if key != "ownerSub"}


def list_owned_children(owner_sub):
    query = {
        "IndexName": OWNER_INDEX,
        "KeyConditionExpression": Key("ownerSub").eq(owner_sub),
    }
    rows = []
    while True:
        page = children.query(**query)
        rows.extend(child_payload(child) for child in page.get("Items", []))
        cursor = page.get("LastEvaluatedKey")
        if not cursor:
            return rows
        query["ExclusiveStartKey"] = cursor


def lambda_handler(event, context):
    try:
        request = event.get("requestContext") or {}
        authorizer = request.get("authorizer") or {}
        claims = (authorizer.get("jwt") or {}).get("claims") or {}
        owner_sub = claims.get("sub")
        if claims.get("token_use") != "access" or not isinstance(owner_sub, str) or not owner_sub:
            return response(401, {"error": "Sign in to continue."})

        method = request.get("http", {}).get("method", "GET")
        path = event.get("rawPath", "/")
        params = event.get("pathParameters") or {}
        child_id = params.get("childId")

        child = None
        if child_id:
            child = children.get_item(
                Key={"childId": child_id},
                ConsistentRead=True,
            ).get("Item")
            if not child or child.get("ownerSub") != owner_sub:
                return response(404, {"error": "Child record not found."})

        if method == "GET" and path.endswith("/children"):
            return response(200, {
                "children": list_owned_children(owner_sub),
                "schedule": {"version": SCHEDULE_VERSION, "source": SCHEDULE_SOURCE},
            })

        if method == "POST" and path.endswith("/children"):
            try:
                body = json.loads(event.get("body") or "{}")
            except (ValueError, TypeError):
                return response(400, {"error": "Send a valid JSON object."})
            if not isinstance(body, dict):
                return response(400, {"error": "Send a valid JSON object."})

            text_fields = ("displayName", "dateOfBirth", "parentEmail", "workerEmail")
            if any(not isinstance(body.get(field, ""), str) for field in text_fields):
                return response(400, {"error": "Name, date of birth, and email fields must be strings."})

            name = body.get("displayName", "").strip()
            dob = body.get("dateOfBirth", "")
            if not name or len(name) > 50 or not body.get("demoConsent"):
                return response(400, {
                    "error": "Enter a short display name and confirm this is synthetic demo data.",
                })
            try:
                birth_date = date.fromisoformat(dob)
                if birth_date.isoformat() != dob:
                    raise ValueError
            except ValueError:
                return response(400, {"error": "Date of birth must be YYYY-MM-DD."})

            doses = []
            for milestone in MILESTONES:
                due = datetime.combine(
                    milestone_date(birth_date, milestone),
                    datetime.min.time(),
                    tzinfo=timezone.utc,
                )
                doses.append({
                    "id": milestone["id"],
                    "label": milestone["label"],
                    "vaccines": milestone["vaccines"],
                    "dueAt": iso(due),
                    "status": "upcoming",
                })

            child = {
                "childId": str(uuid.uuid4()),
                "ownerSub": owner_sub,
                "displayName": name,
                "dateOfBirth": dob,
                "parentEmail": body.get("parentEmail", "").strip(),
                "workerEmail": body.get("workerEmail", "").strip(),
                "createdAt": iso(now()),
                "scheduleVersion": SCHEDULE_VERSION,
                "scheduleSource": SCHEDULE_SOURCE,
                "doses": doses,
                "demoOnly": True,
            }
            child["cardKey"] = write_card(child)
            children.put_item(Item=child)
            next_dose = next((dose for dose in doses if dose["status"] != "complete"), None)
            if next_dose:
                start_dose_workflow(child, next_dose)
            return response(201, {"child": child_payload(child)})

        if method == "GET" and child_id and path.endswith("/events"):
            result = events.query(
                KeyConditionExpression=Key("childId").eq(child_id),
                ScanIndexForward=False,
                Limit=50,
            )
            return response(200, {"events": result.get("Items", [])})

        if method == "GET" and child_id and path.endswith("/card"):
            key = child.get("cardKey") or f"cards/{child_id}.pdf"
            url = s3.generate_presigned_url(
                "get_object",
                Params={
                    "Bucket": os.environ["CARDS_BUCKET"],
                    "Key": key,
                    "ResponseContentDisposition": "inline; filename=vaxtrail-card.pdf",
                    "ResponseCacheControl": "private, no-store",
                },
                ExpiresIn=600,
            )
            return response(200, {"url": url})

        if method == "POST" and child_id and path.endswith("/demo"):
            current = now()
            execution = sfn.start_execution(
                stateMachineArn=os.environ["REMINDER_STATE_MACHINE"],
                name=f"demo-{child_id[:8]}-{uuid.uuid4().hex[:8]}",
                input=json.dumps({
                    "childId": child_id,
                    "doseId": "demo-6-week-dose",
                    "reminderAt": iso(current + timedelta(seconds=3)),
                    "dueAt": iso(current + timedelta(seconds=10)),
                    "escalateAt": iso(current + timedelta(seconds=20)),
                    "demo": True,
                }),
            )
            return response(202, {
                "executionArn": execution["executionArn"],
                "message": "Accelerated reminder workflow started.",
            })

        if method == "POST" and child_id and "/doses/" in path and path.endswith("/complete"):
            dose_id = params.get("doseId")
            dose = next((entry for entry in child["doses"] if entry["id"] == dose_id), None)
            if not dose:
                return response(404, {"error": "Dose milestone not found."})

            previous_doses = child["doses"]
            completed_at = iso(now())
            updated_doses = [
                {**entry, "status": "complete", "completedAt": completed_at}
                if entry["id"] == dose_id else entry
                for entry in previous_doses
            ]
            try:
                children.update_item(
                    Key={"childId": child_id},
                    UpdateExpression="SET doses = :updated",
                    ConditionExpression="ownerSub = :owner AND doses = :previous",
                    ExpressionAttributeValues={
                        ":owner": owner_sub,
                        ":previous": previous_doses,
                        ":updated": updated_doses,
                    },
                )
            except ClientError as exc:
                if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
                    raise
                return response(409, {"error": "The child record changed. Refresh and try again."})

            child["doses"] = updated_doses
            events.put_item(Item={
                "childId": child_id,
                "eventKey": f"{iso(now())}#{uuid.uuid4().hex[:8]}",
                "kind": "dose-recorded",
                "doseId": dose_id,
                "title": f"{dose['label']} marked as recorded",
                "createdAt": iso(now()),
                "channel": "dashboard",
            })
            following = next(
                (entry for entry in updated_doses if entry["status"] != "complete"),
                None,
            )
            if following:
                start_dose_workflow(child, following)
            write_card(child)
            return response(200, {"child": child_payload(child)})

        if method == "GET" and child_id:
            return response(200, {"child": child_payload(child)})

        return response(404, {"error": "Route not found."})
    except Exception as exc:
        print(json.dumps({
            "level": "error",
            "exceptionType": type(exc).__name__,
            "route": event.get("routeKey"),
        }))
        return response(500, {"error": "VaxTrail could not complete that request. Check the Lambda logs."})