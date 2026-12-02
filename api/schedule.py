"""Versioned demo milestones transcribed from Pakistan EPI National Policy 2022."""

from calendar import monthrange
from datetime import date, timedelta

SCHEDULE_VERSION = "Pakistan EPI National Immunization Policy 2022"
SCHEDULE_SOURCE = "https://www.epi.gov.pk/wp-content/uploads/2023/01/NationalImmunizationPolicy2022-compressed.pdf"

MILESTONES = [
    {"id": "birth", "label": "At birth", "ageDays": 0, "vaccines": ["BCG", "OPV-0", "Hepatitis B"]},
    {"id": "week6", "label": "6 weeks", "ageDays": 42, "vaccines": ["OPV-I", "Rota-I", "PCV-I", "Pentavalent-I"]},
    {"id": "week10", "label": "10 weeks", "ageDays": 70, "vaccines": ["OPV-II", "Rota-II", "PCV-II", "Pentavalent-II"]},
    {"id": "week14", "label": "14 weeks", "ageDays": 98, "vaccines": ["OPV-III", "IPV-I", "PCV-III", "Pentavalent-III"]},
    {"id": "month9", "label": "9 months", "ageMonths": 9, "vaccines": ["TCV", "MR-I", "IPV-II"]},
    {"id": "month15", "label": "15 months", "ageMonths": 15, "vaccines": ["MR-II"]},
]


def milestone_date(dob: date, milestone: dict) -> date:
    if "ageMonths" not in milestone:
        return dob + timedelta(days=milestone["ageDays"])
    month_index = dob.month - 1 + milestone["ageMonths"]
    year, month = dob.year + month_index // 12, month_index % 12 + 1
    return date(year, month, min(dob.day, monthrange(year, month)[1]))


def public_schedule():
    return {"version": SCHEDULE_VERSION, "source": SCHEDULE_SOURCE, "milestones": MILESTONES}

