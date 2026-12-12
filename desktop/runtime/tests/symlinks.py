def try_symlink(link, target, *, target_is_directory=False):
    """Return False only when Windows denies the symlink creation privilege."""
    try:
        link.symlink_to(target, target_is_directory=target_is_directory)
    except OSError as exc:
        if getattr(exc, 'winerror', None) != 1314:
            raise
        return False
    return True
