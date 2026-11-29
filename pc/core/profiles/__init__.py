"""Versioned product profiles and installation mappings, independent of the GUI."""

from .service import ProfileStore, validate_profile, validate_installation

__all__ = ["ProfileStore", "validate_profile", "validate_installation"]
