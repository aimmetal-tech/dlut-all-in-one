def credit_progress(progress):
    # The official figures stay separate from credits recognized outside the plan.
    credited = progress["earned"] + progress.get("outsideEarned", 0)
    progress["credited"] = credited
    progress["percent"] = min(100, credited / progress["required"] * 100) if progress["required"] else 0
    for child in progress.get("modules", progress.get("children", [])):
        credit_progress(child)


def prepare_view(view, data):
    if view == "program":
        credit_progress(data)
    if view == "course-table":
        for course in data["courses"]:
            if not course["needsSchedule"]:
                course["status"] = "无需排课"
            elif not course["published"]:
                course["status"] = "排课未发布"
            elif course["exempt"]:
                course["status"] = "免听"
    return data
