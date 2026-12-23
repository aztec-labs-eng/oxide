use aztec::{context::PublicContext, protocol::traits::Packable, state_vars::{DelayedPublicMutable, PublicImmutable}};

// Public reads and writes of the state variables. The compiler copies the library's functions into each function that
// calls them. `inline_never` keeps one copy for each type, so that the class fits in a transaction.

#[inline_never]
pub(crate) unconstrained fn current_value<T, let D: u64>(variable: DelayedPublicMutable<T, D, PublicContext>) -> T
where
    T: Eq + Packable,
{
    variable.get_current_value()
}

#[inline_never]
pub(crate) unconstrained fn scheduled_value<T, let D: u64>(
    variable: DelayedPublicMutable<T, D, PublicContext>,
) -> (T, u64)
where
    T: Eq + Packable,
{
    variable.get_scheduled_value()
}

#[inline_never]
pub(crate) unconstrained fn schedule_value<T, let D: u64>(variable: DelayedPublicMutable<T, D, PublicContext>, value: T)
where
    T: Eq + Packable,
{
    variable.schedule_value_change(value);
}

#[inline_never]
pub(crate) unconstrained fn read_immutable<T>(variable: PublicImmutable<T, PublicContext>) -> T
where
    T: Eq + Packable,
{
    variable.read()
}
