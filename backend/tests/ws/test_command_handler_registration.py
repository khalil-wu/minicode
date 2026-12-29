from importlib import import_module
from inspect import signature
from pkgutil import iter_modules
from types import SimpleNamespace

from backend.commands.registry import CommandRegistry
from backend.ws import handlers


def test_every_websocket_handler_module_reaches_the_session_registry():
    expected = {}
    for module in iter_modules(handlers.__path__, handlers.__name__ + "."):
        domain = import_module(module.name)
        for name, handler in domain.HANDLERS.items():
            assert name not in expected, f"Duplicate command {name} in {module.name}"
            expected[name] = handler

    assert handlers.HANDLERS == expected
    registry = CommandRegistry()
    handlers.register_domain_handlers(SimpleNamespace(command_registry=registry))
    assert set(registry.list_commands()) == set(expected)
    for name in expected:
        # The dispatcher supplies only the payload after the session is bound.
        signature(registry.get(name)).bind({})
